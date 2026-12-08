package backoff

import (
	"context"
	"math"
	"math/rand"
	"sync"
	"time"
)

// Config configures exponential backoff with optional jitter.
type Config struct {
	InitialDelay time.Duration
	MaxDelay     time.Duration
	Multiplier   float64
	JitterRatio  float64
}

// Backoff computes bounded exponential backoff delays with jitter.
type Backoff struct {
	cfg     Config
	attempt int
	mu      sync.Mutex
	rng     *rand.Rand
}

// New creates a Backoff instance with safe defaults for zero-valued fields.
func New(cfg Config) *Backoff {
	if cfg.InitialDelay <= 0 {
		cfg.InitialDelay = 1 * time.Second
	}
	if cfg.MaxDelay <= 0 {
		cfg.MaxDelay = 60 * time.Second
	}
	if cfg.Multiplier < 1.0 {
		cfg.Multiplier = 2.0
	}
	if cfg.JitterRatio < 0 {
		cfg.JitterRatio = 0
	}
	if cfg.JitterRatio > 1 {
		cfg.JitterRatio = 1
	}
	return &Backoff{
		cfg: cfg,
		rng: rand.New(rand.NewSource(time.Now().UnixNano())),
	}
}

// Next returns the next backoff duration and increments the attempt counter.
func (b *Backoff) Next() time.Duration {
	b.mu.Lock()
	defer b.mu.Unlock()

	delayFloat := float64(b.cfg.InitialDelay) * math.Pow(b.cfg.Multiplier, float64(b.attempt))
	if delayFloat > float64(b.cfg.MaxDelay) {
		delayFloat = float64(b.cfg.MaxDelay)
	}
	b.attempt++

	if b.cfg.JitterRatio > 0 {
		// Symmetric jitter within +/- JitterRatio of the computed delay.
		offset := (b.rng.Float64()*2 - 1) * b.cfg.JitterRatio * delayFloat
		delayFloat += offset
		if delayFloat < 0 {
			delayFloat = 0
		}
		if delayFloat > float64(b.cfg.MaxDelay) {
			delayFloat = float64(b.cfg.MaxDelay)
		}
	}

	return time.Duration(delayFloat)
}

// Reset resets the attempt counter back to zero after a healthy connection.
func (b *Backoff) Reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.attempt = 0
}

// Attempt returns the current retry attempt count.
func (b *Backoff) Attempt() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.attempt
}

// Wait sleeps for the next backoff duration or returns early if ctx is canceled.
func (b *Backoff) Wait(ctx context.Context) error {
	delay := b.Next()
	timer := time.NewTimer(delay)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
