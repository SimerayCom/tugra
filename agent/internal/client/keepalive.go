package client

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// Liveness of the hub socket. A network outage that drops packets without resetting the connection leaves a half-open
// TCP socket: our writes are accepted by the kernel, the reads never return, and no error ever surfaces. The hub's own
// keepalive sweep closes ITS side, but we would never learn about it, so the agent watches the socket itself: anything
// the hub sends (a message, its 30 s ping, a pong to ours) proves the path works; silence for keepaliveIdleTimeout
// tears the connection down so the supervisor's reconnect/backoff loop runs.
//
// The values are variables only so the tests can shrink them. Rationale for the defaults:
//   - keepalivePingEvery 15 s: our own ping makes an otherwise idle (or old, ping-less) hub answer, so inbound traffic
//     exists at least every 15 s on a healthy path whatever hub version is on the other end.
//   - keepaliveIdleTimeout 45 s: three missed pings (and 1.5 hub sweeps); a single lost pong or a short stall is not a
//     dead peer, while the worst-case detection time stays at idle timeout + one check, i.e. under 50 s.
//   - keepaliveCheckEvery 5 s: granularity of the check (and of the ping schedule).
//   - writeTimeout 15 s: a write that cannot make progress (full send buffer on a dead path) closes the socket instead of
//     holding the write lock — and with it the heartbeat loop — forever.
var (
	keepalivePingEvery   = 15 * time.Second
	keepaliveIdleTimeout = 45 * time.Second
	keepaliveCheckEvery  = 5 * time.Second
	writeTimeout         = 15 * time.Second
)

// liveness records when the hub last sent us anything (monotonic clock).
type liveness struct {
	base time.Time
	last atomic.Int64 // time.Since(base) of the last inbound frame
}

func newLiveness() *liveness { return &liveness{base: time.Now()} }

func (l *liveness) touch() { l.last.Store(int64(time.Since(l.base))) }

// idle is how long nothing has arrived from the hub.
func (l *liveness) idle() time.Duration { return time.Since(l.base) - time.Duration(l.last.Load()) }

// watch pings the hub on schedule and, once the socket has been silent for keepaliveIdleTimeout, reports why through
// onDead and closes it without a close handshake (the peer cannot answer one). It returns when ctx ends or the socket
// is judged dead.
func (l *liveness) watch(ctx context.Context, conn *websocket.Conn, onDead func(error)) {
	t := time.NewTicker(keepaliveCheckEvery)
	defer t.Stop()
	var pinging atomic.Bool
	var lastPing time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if idle := l.idle(); idle >= keepaliveIdleTimeout {
			onDead(fmt.Errorf("hub unresponsive: nothing received for %s (half-open connection); reconnecting", idle.Round(time.Second)))
			_ = conn.CloseNow()
			return
		}
		if time.Since(lastPing) < keepalivePingEvery || !pinging.CompareAndSwap(false, true) {
			continue
		}
		lastPing = time.Now()
		go func() {
			defer pinging.Store(false)
			pctx, cancel := context.WithTimeout(ctx, keepalivePingEvery)
			defer cancel()
			// The pong (or any other frame) is what the idle check reads; a failed ping needs no handling here. Its write
			// is bounded by pctx, so a blocked one closes the socket instead of leaking.
			_ = conn.Ping(pctx)
		}()
	}
}

// writeJSON writes one message with a bounded write: when the deadline passes the library closes the connection, so a
// stuck write ends the session instead of blocking every sender behind the write lock.
func writeJSON(ctx context.Context, conn *websocket.Conn, v any) error {
	wctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	return wsjson.Write(wctx, conn, v)
}

// readJSON is wsjson.Read that also reports progress: touch is called when a message starts and for every chunk of it,
// so a large message still arriving over a slow link is not mistaken for silence.
func readJSON(ctx context.Context, conn *websocket.Conn, v any, touch func()) error {
	_, r, err := conn.Reader(ctx)
	if err != nil {
		return fmt.Errorf("failed to read JSON message: %w", err)
	}
	touch()
	b, err := io.ReadAll(touchReader{r: r, touch: touch})
	if err != nil {
		return fmt.Errorf("failed to read JSON message: %w", err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		_ = conn.Close(websocket.StatusInvalidFramePayloadData, "failed to unmarshal JSON")
		return fmt.Errorf("failed to unmarshal JSON: %w", err)
	}
	return nil
}

type touchReader struct {
	r     io.Reader
	touch func()
}

func (t touchReader) Read(p []byte) (int, error) {
	n, err := t.r.Read(p)
	if n > 0 {
		t.touch()
	}
	return n, err
}
