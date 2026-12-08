package backoff

import (
	"context"
	"testing"
	"time"
)

func TestBackoffExponentialGrowthAndCap(t *testing.T) {
	b := New(Config{
		InitialDelay: 100 * time.Millisecond,
		MaxDelay:     500 * time.Millisecond,
		Multiplier:   2.0,
		JitterRatio:  0,
	})

	expected := []time.Duration{
		100 * time.Millisecond,
		200 * time.Millisecond,
		400 * time.Millisecond,
		500 * time.Millisecond,
		500 * time.Millisecond,
	}

	for i, want := range expected {
		got := b.Next()
		if got != want {
			t.Fatalf("attempt %d: got %v, want %v", i, got, want)
		}
	}

	b.Reset()
	if b.Attempt() != 0 {
		t.Fatalf("expected attempt 0 after Reset, got %d", b.Attempt())
	}
	if got := b.Next(); got != 100*time.Millisecond {
		t.Fatalf("expected first delay after Reset to be 100ms, got %v", got)
	}
}

func TestBackoffJitterBounds(t *testing.T) {
	b := New(Config{
		InitialDelay: 1 * time.Second,
		MaxDelay:     10 * time.Second,
		Multiplier:   2.0,
		JitterRatio:  0.25,
	})

	for i := 0; i < 20; i++ {
		b.Reset()
		got := b.Next()
		if got < 750*time.Millisecond || got > 1250*time.Millisecond {
			t.Fatalf("jittered delay out of bounds [750ms, 1250ms]: %v", got)
		}
	}
}

func TestBackoffWaitRespectsContextCancel(t *testing.T) {
	b := New(Config{
		InitialDelay: 5 * time.Second,
		MaxDelay:     10 * time.Second,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()

	err := b.Wait(ctx)
	if err == nil {
		t.Fatal("expected Wait to return context error on cancel")
	}
}
