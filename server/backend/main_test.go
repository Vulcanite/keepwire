package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"syscall"
	"testing"
	"time"
)

// 192.0.2.0/24 is reserved for documentation, so no interface has this address.
const missing = "192.0.2.1:8443"

func TestListen(t *testing.T) {
	log := slog.New(slog.DiscardHandler)

	t.Run("gives up when the wait is over", func(t *testing.T) {
		start := time.Now()
		_, err := listen(t.Context(), missing, 600*time.Millisecond, log)
		if !errors.Is(err, syscall.EADDRNOTAVAIL) {
			t.Fatalf("got %v", err)
		}
		if took := time.Since(start); took < 600*time.Millisecond || took > 5*time.Second {
			t.Errorf("took %s", took)
		}
	})

	t.Run("stops waiting when the service stops", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer cancel()
		start := time.Now()
		if _, err := listen(ctx, missing, time.Minute, log); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("got %v", err)
		}
		if took := time.Since(start); took > 5*time.Second {
			t.Errorf("took %s", took)
		}
	})

	t.Run("does not wait for other errors", func(t *testing.T) {
		busy, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer busy.Close()
		start := time.Now()
		if _, err := listen(t.Context(), busy.Addr().String(), time.Minute, log); !errors.Is(err, syscall.EADDRINUSE) {
			t.Fatalf("got %v", err)
		}
		if took := time.Since(start); took > 5*time.Second {
			t.Errorf("took %s", took)
		}
	})
}
