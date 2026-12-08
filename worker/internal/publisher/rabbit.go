package publisher

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
	"github.com/tradestream/worker/internal/backoff"
)

// RabbitConfig holds RabbitMQ topology and connection parameters.
type RabbitConfig struct {
	URL        string
	Exchange   string
	Queue      string
	RoutingKey string
}

// RabbitPublisher maintains a confirmed AMQP channel with reconnect handling.
type RabbitPublisher struct {
	cfg     RabbitConfig
	logger  *slog.Logger
	backoff *backoff.Backoff

	mu       sync.Mutex
	conn     *amqp.Connection
	ch       *amqp.Channel
	confirms <-chan amqp.Confirmation
}

// NewRabbitPublisher constructs a RabbitPublisher (call Connect before Publish).
func NewRabbitPublisher(cfg RabbitConfig, logger *slog.Logger) *RabbitPublisher {
	if logger == nil {
		logger = slog.Default()
	}
	return &RabbitPublisher{
		cfg:    cfg,
		logger: logger,
		backoff: backoff.New(backoff.Config{
			InitialDelay: 1 * time.Second,
			MaxDelay:     30 * time.Second,
			Multiplier:   2.0,
			JitterRatio:  0.15,
		}),
	}
}

// Connect establishes a RabbitMQ connection, declares topology, and enables publisher confirms.
func (p *RabbitPublisher) Connect(ctx context.Context) error {
	for {
		if err := p.connectOnce(); err == nil {
			p.backoff.Reset()
			return nil
		} else {
			p.logger.Warn("rabbitmq connection failed, retrying", "error", err)
		}

		if err := p.backoff.Wait(ctx); err != nil {
			return err
		}
	}
}

func (p *RabbitPublisher) connectOnce() error {
	p.mu.Lock()
	defer p.mu.Unlock()

	p.closeLocked()

	conn, err := amqp.Dial(p.cfg.URL)
	if err != nil {
		return fmt.Errorf("amqp dial: %w", err)
	}

	ch, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return fmt.Errorf("amqp channel: %w", err)
	}

	if err := ch.ExchangeDeclare(
		p.cfg.Exchange,
		"topic",
		true,  // durable
		false, // auto-deleted
		false, // internal
		false, // no-wait
		nil,
	); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return fmt.Errorf("declare exchange: %w", err)
	}

	if _, err := ch.QueueDeclare(
		p.cfg.Queue,
		true,  // durable
		false, // delete when unused
		false, // exclusive
		false, // no-wait
		nil,
	); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return fmt.Errorf("declare queue: %w", err)
	}

	if err := ch.QueueBind(
		p.cfg.Queue,
		p.cfg.RoutingKey,
		p.cfg.Exchange,
		false,
		nil,
	); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return fmt.Errorf("bind queue: %w", err)
	}

	if err := ch.Confirm(false); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return fmt.Errorf("enable publisher confirms: %w", err)
	}

	p.confirms = ch.NotifyPublish(make(chan amqp.Confirmation, 64))
	p.conn = conn
	p.ch = ch
	p.logger.Info("rabbitmq publisher ready",
		"exchange", p.cfg.Exchange,
		"queue", p.cfg.Queue,
		"routing_key", p.cfg.RoutingKey,
	)
	return nil
}

// Publish sends a persistent raw tick message to RabbitMQ and awaits broker confirmation.
func (p *RabbitPublisher) Publish(ctx context.Context, body []byte) error {
	if err := p.publishOnce(ctx, body); err == nil {
		return nil
	} else {
		p.logger.Warn("rabbitmq publish failed, attempting reconnect", "error", err)
	}

	if err := p.Connect(ctx); err != nil {
		return err
	}
	return p.publishOnce(ctx, body)
}

func (p *RabbitPublisher) publishOnce(ctx context.Context, body []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.ch == nil || p.conn == nil || p.conn.IsClosed() {
		return fmt.Errorf("rabbitmq channel not connected")
	}

	pubCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	err := p.ch.PublishWithContext(
		pubCtx,
		p.cfg.Exchange,
		p.cfg.RoutingKey,
		false,
		false,
		amqp.Publishing{
			ContentType:  "application/json",
			DeliveryMode: amqp.Persistent,
			Timestamp:    time.Now().UTC(),
			Body:         body,
		},
	)
	if err != nil {
		return err
	}

	select {
	case confirm, ok := <-p.confirms:
		if !ok {
			return fmt.Errorf("rabbitmq confirm channel closed")
		}
		if !confirm.Ack {
			return fmt.Errorf("rabbitmq nacked message deliveryTag=%d", confirm.DeliveryTag)
		}
		return nil
	case <-pubCtx.Done():
		return fmt.Errorf("rabbitmq confirm timeout: %w", pubCtx.Err())
	}
}

// Close closes the underlying AMQP channel and connection cleanly.
func (p *RabbitPublisher) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closeLocked()
}

func (p *RabbitPublisher) closeLocked() {
	if p.ch != nil {
		_ = p.ch.Close()
		p.ch = nil
	}
	if p.conn != nil {
		_ = p.conn.Close()
		p.conn = nil
	}
	p.confirms = nil
}
