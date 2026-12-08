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
// the hub sends (a message, its 30 s ping, a pong to ours) proves the path works; silence for idleTimeout tears the
// connection down so the supervisor's reconnect/backoff loop runs.
//
// Rationale for the defaults:
//   - pingEvery 15 s: our own ping makes an otherwise idle (or old, ping-less) hub answer, so inbound traffic exists at
//     least every 15 s on a healthy path whatever hub version is on the other end.
//   - idleTimeout 45 s: three missed pings (and 1.5 hub sweeps); a single lost pong or a short stall is not a dead peer,
//     while the worst-case detection time stays at idle timeout + one check, i.e. under 50 s.
//   - checkEvery 5 s: granularity of the check (and of the ping schedule).
//   - writeTimeout 15 s: bounds one send END TO END (waiting for the write lock included); a write that cannot make
//     progress (full send buffer on a dead path) closes the socket instead of holding the lock — and with it the
//     heartbeat loop — forever.
type keepaliveSettings struct {
	pingEvery, idleTimeout, checkEvery, writeTimeout time.Duration
}

// keepalive is read ONCE at the start of a session (runOnce), never while one runs, so tests can shrink it between
// sessions without racing the goroutines of a running one.
var keepalive = keepaliveSettings{
	pingEvery:    15 * time.Second,
	idleTimeout:  45 * time.Second,
	checkEvery:   5 * time.Second,
	writeTimeout: 15 * time.Second,
}

// liveness records when the hub last sent us anything (monotonic clock).
type liveness struct {
	base time.Time
	last atomic.Int64 // time.Since(base) of the last inbound frame
	dead atomic.Pointer[error]
}

func newLiveness() *liveness { return &liveness{base: time.Now()} }

func (l *liveness) touch() { l.last.Store(int64(time.Since(l.base))) }

// idle is how long nothing has arrived from the hub.
func (l *liveness) idle() time.Duration { return time.Since(l.base) - time.Duration(l.last.Load()) }

// deadErr is why watch judged the hub dead (nil while it has not).
func (l *liveness) deadErr() error {
	if e := l.dead.Load(); e != nil {
		return *e
	}
	return nil
}

// watch pings the hub on schedule and, once the socket has been silent for the idle timeout, records the reason (deadErr)
// and then aborts the socket without a close handshake (the peer cannot answer one). The reason is stored BEFORE the
// abort, so the read error the abort causes can never mask it, and watch only returns after the abort is done, so the
// session can wait for it. It also returns when ctx ends.
func (l *liveness) watch(ctx context.Context, conn *websocket.Conn, ka keepaliveSettings) {
	t := time.NewTicker(ka.checkEvery)
	defer t.Stop()
	var pinging atomic.Bool
	var lastPing time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if idle := l.idle(); idle >= ka.idleTimeout {
			err := fmt.Errorf("hub unresponsive: nothing received for %s (half-open connection); reconnecting", idle.Round(time.Second))
			l.dead.Store(&err)
			_ = conn.CloseNow()
			return
		}
		if time.Since(lastPing) < ka.pingEvery || !pinging.CompareAndSwap(false, true) {
			continue
		}
		lastPing = time.Now()
		go func() {
			defer pinging.Store(false)
			pctx, cancel := context.WithTimeout(ctx, ka.pingEvery)
			defer cancel()
			// The pong (or any other frame) is what the idle check reads; a failed ping needs no handling here. Its write
			// is bounded by pctx, so a blocked one closes the socket instead of leaking.
			_ = conn.Ping(pctx)
		}()
	}
}

// sender serializes the session's writes and bounds each send end to end: the deadline starts BEFORE waiting for the
// write lock, so a send queued behind slow writers cannot wait longer than the timeout, and it sees cancellation. When
// a write's deadline passes the library closes the connection, so a stuck write ends the session.
type sender struct {
	ctx     context.Context
	conn    *websocket.Conn
	timeout time.Duration
	sem     chan struct{} // 1-slot lock that can be waited on with a deadline
}

func newSender(ctx context.Context, conn *websocket.Conn, timeout time.Duration) *sender {
	return &sender{ctx: ctx, conn: conn, timeout: timeout, sem: make(chan struct{}, 1)}
}

func (s *sender) send(v any) error {
	wctx, cancel := context.WithTimeout(s.ctx, s.timeout)
	defer cancel()
	select {
	case s.sem <- struct{}{}:
	case <-wctx.Done():
		return fmt.Errorf("write lock not acquired: %w", wctx.Err())
	}
	defer func() { <-s.sem }()
	return wsjson.Write(wctx, s.conn, v)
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
