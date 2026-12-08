package binance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/tradestream/worker/internal/backoff"
)

const (
	defaultReadTimeout   = 90 * time.Second
	defaultPingInterval  = 30 * time.Second
	defaultHealthyWindow = 30 * time.Second
)

// Handler consumes raw validated kline JSON frames from Binance WebSocket.
type Handler func(ctx context.Context, rawTick []byte) error

// Client streams kline events from Binance WebSocket with automatic reconnection.
type Client struct {
	wsURL         string
	logger        *slog.Logger
	backoff       *backoff.Backoff
	dialer        *websocket.Dialer
	readTimeout   time.Duration
	pingInterval  time.Duration
	healthyWindow time.Duration
}

// BuildStreamURL builds a combined Binance stream URL for the provided symbols and interval.
func BuildStreamURL(baseURL string, symbols []string, interval string) (string, error) {
	if strings.TrimSpace(baseURL) == "" {
		return "", errors.New("baseURL is required")
	}
	if strings.TrimSpace(interval) == "" {
		interval = "kline_1m"
	}

	streams := make([]string, 0, len(symbols))
	seen := make(map[string]struct{}, len(symbols))
	for _, raw := range symbols {
		sym := strings.ToLower(strings.TrimSpace(raw))
		if sym == "" {
			continue
		}
		if _, exists := seen[sym]; exists {
			continue
		}
		seen[sym] = struct{}{}
		streams = append(streams, fmt.Sprintf("%s@%s", sym, interval))
	}

	if len(streams) == 0 {
		return "", errors.New("at least one symbol is required")
	}

	parsed, err := url.Parse(baseURL)
	if err != nil {
		return "", fmt.Errorf("invalid baseURL: %w", err)
	}

	// Preserve literal '@' and '/' required by Binance combined stream endpoint.
	streamParam := "streams=" + strings.Join(streams, "/")
	if parsed.RawQuery != "" {
		parsed.RawQuery = parsed.RawQuery + "&" + streamParam
	} else {
		parsed.RawQuery = streamParam
	}
	return parsed.String(), nil
}

// IsKlinePayload verifies that a raw WebSocket frame carries a Binance kline payload.
func IsKlinePayload(raw []byte) bool {
	var envelope struct {
		Event string          `json:"e"`
		Data  json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return false
	}
	if envelope.Event == "kline" {
		return true
	}
	if len(envelope.Data) > 0 {
		var inner struct {
			Event string `json:"e"`
		}
		if err := json.Unmarshal(envelope.Data, &inner); err == nil && inner.Event == "kline" {
			return true
		}
	}
	return false
}

// NewClient creates a resilient Binance WebSocket client.
func NewClient(wsURL string, logger *slog.Logger, bo *backoff.Backoff) *Client {
	if logger == nil {
		logger = slog.Default()
	}
	if bo == nil {
		bo = backoff.New(backoff.Config{
			InitialDelay: 1 * time.Second,
			MaxDelay:     60 * time.Second,
			Multiplier:   2.0,
			JitterRatio:  0.2,
		})
	}
	return &Client{
		wsURL:         wsURL,
		logger:        logger,
		backoff:       bo,
		dialer:        websocket.DefaultDialer,
		readTimeout:   defaultReadTimeout,
		pingInterval:  defaultPingInterval,
		healthyWindow: defaultHealthyWindow,
	}
}

// Run maintains a continuous stream connection until ctx is canceled.
func (c *Client) Run(ctx context.Context, handler Handler) error {
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		connectedAt := time.Now()
		err := c.streamOnce(ctx, handler)
		if ctx.Err() != nil {
			return ctx.Err()
		}

		if time.Since(connectedAt) >= c.healthyWindow {
			c.backoff.Reset()
		}

		delay := c.backoff.Next()
		c.logger.Warn("binance websocket disconnected, scheduling reconnect",
			"error", err,
			"attempt", c.backoff.Attempt(),
			"retry_in", delay.String(),
		)

		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (c *Client) streamOnce(ctx context.Context, handler Handler) error {
	conn, resp, err := c.dialer.DialContext(ctx, c.wsURL, nil)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		return fmt.Errorf("dial %s: %w", c.wsURL, err)
	}
	defer conn.Close()

	c.logger.Info("connected to binance websocket", "url", c.wsURL)

	_ = conn.SetReadDeadline(time.Now().Add(c.readTimeout))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(c.readTimeout))
	})
	conn.SetPingHandler(func(appData string) error {
		_ = conn.SetReadDeadline(time.Now().Add(c.readTimeout))
		return conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(5*time.Second))
	})

	done := make(chan struct{})
	defer close(done)

	// Close connection immediately when context is canceled so ReadMessage unblocks.
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, "shutdown"),
				time.Now().Add(2*time.Second),
			)
			_ = conn.Close()
		case <-done:
		}
	}()

	// Send periodic keepalive pings so idle network hops don't drop the socket.
	go func() {
		ticker := time.NewTicker(c.pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-done:
				return
			case <-ticker.C:
				if err := conn.WriteControl(websocket.PingMessage, []byte("keepalive"), time.Now().Add(5*time.Second)); err != nil {
					return
				}
			}
		}
	}()

	for {
		_, payload, err := conn.ReadMessage()
		if err != nil {
			return fmt.Errorf("read message: %w", err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(c.readTimeout))

		if !IsKlinePayload(payload) {
			continue
		}
		if err := handler(ctx, payload); err != nil {
			return fmt.Errorf("publish tick: %w", err)
		}
	}
}
