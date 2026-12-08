package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/tradestream/worker/internal/binance"
	"github.com/tradestream/worker/internal/publisher"
)

func envOrDefault(key, fallback string) string {
	if val := strings.TrimSpace(os.Getenv(key)); val != "" {
		return val
	}
	return fallback
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	baseWSURL := envOrDefault("BINANCE_WS_URL", "wss://stream.binance.com:9443/stream")
	symbolsRaw := envOrDefault("BINANCE_WS_SYMBOLS", "btcusdt,ethusdt")
	symbols := strings.Split(symbolsRaw, ",")

	streamURL, err := binance.BuildStreamURL(baseWSURL, symbols, "kline_1m")
	if err != nil {
		logger.Error("invalid binance stream configuration", "error", err)
		os.Exit(1)
	}

	rabbitCfg := publisher.RabbitConfig{
		URL:        envOrDefault("RABBITMQ_URL", "amqp://tradestream:tradestream_local_rabbit_pw@rabbitmq:5672"),
		Exchange:   envOrDefault("RABBITMQ_EXCHANGE", "market.ticks"),
		Queue:      envOrDefault("RABBITMQ_QUEUE", "kline.1m.ticks"),
		RoutingKey: envOrDefault("RABBITMQ_ROUTING_KEY", "kline.1m"),
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pub := publisher.NewRabbitPublisher(rabbitCfg, logger)
	defer pub.Close()

	logger.Info("starting tradestream go market worker", "stream_url", streamURL)
	if err := pub.Connect(ctx); err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		logger.Error("failed initial rabbitmq connect", "error", err)
		os.Exit(1)
	}

	wsClient := binance.NewClient(streamURL, logger, nil)
	err = wsClient.Run(ctx, func(pubCtx context.Context, rawTick []byte) error {
		return pub.Publish(pubCtx, rawTick)
	})
	if err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("worker stopped with error", "error", err)
		os.Exit(1)
	}

	logger.Info("tradestream go market worker stopped cleanly")
}
