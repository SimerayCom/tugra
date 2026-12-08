package client

import (
	"testing"
	"time"
)

// Reconnect waits are spread so a fleet that lost the hub together does not redial together, and stay within +-20% so the
// backoff schedule still holds.
func TestJitteredStaysWithinBoundsAndVaries(t *testing.T) {
	seen := map[time.Duration]bool{}
	for i := 0; i < 200; i++ {
		got := jittered(10 * time.Second)
		if got < 8*time.Second || got > 12*time.Second {
			t.Fatalf("jittered(10s) = %v, outside 8s..12s", got)
		}
		seen[got] = true
	}
	if len(seen) < 50 {
		t.Fatalf("only %d distinct waits out of 200: no real jitter", len(seen))
	}
}
