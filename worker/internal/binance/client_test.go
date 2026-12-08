package binance

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/tradestream/worker/internal/backoff"
)

func TestBuildStreamURL(t *testing.T) {
	got, err := BuildStreamURL("wss://stream.binance.com:9443/stream", []string{"BTCUSDT", " ethusdt ", "BTCUSDT"}, "kline_1m")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := "wss://stream.binance.com:9443/stream?streams=btcusdt%40kline_1m%2Fethusdt%40kline_1m"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}

	if _, err := BuildStreamURL("wss://stream.binance.com:9443/stream", nil, "kline_1m"); err == nil {
		t.Fatal("expected error when symbols are empty")
	}
}

func TestIsKlinePayload(t *testing.T) {
	combined := []byte(`{"stream":"btcusdt@kline_1m","data":{"e":"kline","s":"BTCUSDT","k":{"t":1700000000000}}}`)
	raw := []byte(`{"e":"kline","s":"ETHUSDT","k":{"t":1700000000000}}`)
	ack := []byte(`{"result":null,"id":1}`)

	if !IsKlinePayload(combined) {
		t.Fatal("expected combined kline payload to return true")
	}
	if !IsKlinePayload(raw) {
		t.Fatal("expected raw kline payload to return true")
	}
	if IsKlinePayload(ack) {
		t.Fatal("expected subscription ack payload to return false")
	}
}

func TestClientReconnectsAndStreamsTicks(t *testing.T) {
	upgrader := websocket.Upgrader{}
	var connections atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Fatalf("upgrade failed: %v", err)
		}
		defer conn.Close()

		connNum := connections.Add(1)
		if connNum == 1 {
			// Send one frame then forcibly drop connection to trigger reconnect.
			_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"stream":"btcusdt@kline_1m","data":{"e":"kline","s":"BTCUSDT"}}`))
			return
		}
		_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"stream":"ethusdt@kline_1m","data":{"e":"kline","s":"ETHUSDT"}}`))
		time.Sleep(100 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	bo := backoff.New(backoff.Config{
		InitialDelay: 10 * time.Millisecond,
		MaxDelay:     20 * time.Millisecond,
		JitterRatio:  0,
	})
	client := NewClient(wsURL, slog.Default(), bo)
	client.readTimeout = 500 * time.Millisecond
	client.pingInterval = 250 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	var received []string
	_ = client.Run(ctx, func(_ context.Context, rawTick []byte) error {
		received = append(received, string(rawTick))
		if len(received) >= 2 {
			cancel()
		}
		return nil
	})

	if connections.Load() < 2 {
		t.Fatalf("expected reconnect (at least 2 connections), got %d", connections.Load())
	}
	if len(received) < 2 {
		t.Fatalf("expected 2 ticks across reconnect, got %d", len(received))
	}
}
