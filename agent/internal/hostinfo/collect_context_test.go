package hostinfo

import (
	"context"
	"errors"
	"testing"
	"time"
)

// Collection is bounded process-wide: while one runs, another waits its turn and gives up as soon as its own context ends.
func TestCollectContextWaitsForTheSlotAndFollowsItsContext(t *testing.T) {
	collectSlot <- struct{}{} // another connection's collection is running
	defer func() { <-collectSlot }()
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	_, err := CollectContext(ctx)
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(t0) > 2*time.Second {
		t.Fatalf("CollectContext behind a busy slot: err=%v after %v, want its own deadline soon", err, time.Since(t0))
	}
}

// A collection whose context is already gone does no work and says so.
func TestCollectContextCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := CollectContext(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v, want context.Canceled", err)
	}
}

// An answer cut short by a cancelled context is never cached for the life of the process.
func TestHostKeyCacheIgnoresACancelledRun(t *testing.T) {
	hostKeyMu.Lock()
	hostKeyDone, hostKeyFps = false, nil
	hostKeyMu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_ = cachedHostSSHHostKeyFps(ctx, "")
	hostKeyMu.Lock()
	cached := hostKeyDone
	hostKeyMu.Unlock()
	if cached {
		t.Fatal("a cancelled run was cached")
	}
	_ = cachedHostSSHHostKeyFps(context.Background(), "")
	hostKeyMu.Lock()
	cached = hostKeyDone
	hostKeyMu.Unlock()
	if !cached {
		t.Fatal("a completed run was not cached")
	}
}
