package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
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
//   - writeTimeout 15 s: how long a write may make NO progress (and how long a best-effort message waits for the write
//     slot); a stalled socket is closed after it, while a large message that keeps draining is never cut (see sender).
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

// fail records why the session is going down; the first cause wins, so the error an abort causes in some other goroutine
// can never replace the real reason.
func (l *liveness) fail(err error) { l.dead.CompareAndSwap(nil, &err) }

// cause is the recorded reason when there is one, else err.
func (l *liveness) cause(err error) error {
	if d := l.deadErr(); d != nil {
		return d
	}
	return err
}

// deadErr is why the session was judged dead (nil while it was not).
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
			l.fail(fmt.Errorf("hub unresponsive: nothing received for %s (half-open connection); reconnecting", idle.Round(time.Second)))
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

// sendChunk is how much of one message is written per frame. A large message goes out as several frames of this size, so
// the library's write lock is released between them and a pong (or our ping) is never stuck behind a multi-MB payload —
// the hub's own keepalive would otherwise drop a healthy agent that is busy sending a big result.
const sendChunk = 64 << 10

// errSlotBusy means a best-effort message was dropped because the write slot stayed taken for a whole write timeout. It
// says nothing about the socket's health: callers skip the message (metrics and heartbeats are periodic anyway).
var errSlotBusy = errors.New("send skipped: the write slot is busy")

// sender serializes the session's writes on one socket.
//
// A write's deadline is about PROGRESS, not total time: the timer is re-armed after every chunk, so a large message that
// drains slowly but steadily completes, while one whose chunk makes no progress for writeTimeout closes the socket (the
// library closes the connection when a write's context ends) and records the cause. The wait for the slot is separate:
// best-effort messages give up after writeTimeout (errSlotBusy, socket untouched); important ones (results, replies)
// wait for the slot as long as the session lives — every holder is itself bounded by the progress rule, so that wait
// ends when the holder finishes or the socket is closed.
type sender struct {
	ctx  context.Context
	conn *websocket.Conn
	ka   keepaliveSettings
	fail func(error) // records why the session is being torn down (first cause wins)
	sem  chan struct{}
}

func newSender(ctx context.Context, conn *websocket.Conn, ka keepaliveSettings, fail func(error)) *sender {
	if fail == nil {
		fail = func(error) {}
	}
	return &sender{ctx: ctx, conn: conn, ka: ka, fail: fail, sem: make(chan struct{}, 1)}
}

// send writes an important message.
func (s *sender) send(v any) error { return s.do(v, 0) }

// sendBestEffort writes a message that may be dropped (telemetry): errSlotBusy when it could not get the slot in time.
func (s *sender) sendBestEffort(v any) error { return s.do(v, s.ka.writeTimeout) }

func (s *sender) do(v any, slotWait time.Duration) error {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("failed to marshal JSON: %w", err)
	}
	var expire <-chan time.Time
	if slotWait > 0 {
		t := time.NewTimer(slotWait)
		defer t.Stop()
		expire = t.C
	}
	select {
	case s.sem <- struct{}{}:
	case <-expire:
		return errSlotBusy
	case <-s.ctx.Done():
		return s.ctx.Err()
	}
	defer func() { <-s.sem }()
	return s.write(b)
}

func (s *sender) write(b []byte) error {
	wctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	var stalled atomic.Bool
	stall := time.AfterFunc(s.ka.writeTimeout, func() { stalled.Store(true); cancel() })
	defer stall.Stop()
	w, err := s.conn.Writer(wctx, websocket.MessageText)
	for off := 0; err == nil && off < len(b); {
		n := min(sendChunk, len(b)-off)
		if _, err = w.Write(b[off : off+n]); err == nil {
			off += n
			stall.Reset(s.ka.writeTimeout)
		}
	}
	if err == nil {
		err = w.Close()
	}
	if err != nil && stalled.Load() {
		err = fmt.Errorf("hub write stalled: no progress for %s; reconnecting: %w", s.ka.writeTimeout, err)
		s.fail(err)
	}
	return err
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

// progressConn reports every inbound byte to touch. Liveness is judged on the raw connection, below the WebSocket frame
// reader: one large frame trickling in over a slow link keeps the path demonstrably alive even though the frame (and the
// pong queued behind it) completes later than the idle window.
type progressConn struct {
	net.Conn
	touch func()
}

func (p progressConn) Read(b []byte) (int, error) {
	n, err := p.Conn.Read(b)
	if n > 0 {
		p.touch()
	}
	return n, err
}

// trackInbound makes every connection the client dials report its inbound bytes to touch.
func trackInbound(hc *http.Client, touch func()) {
	tr, ok := hc.Transport.(*http.Transport)
	if !ok {
		return
	}
	dial := tr.DialContext
	if dial == nil {
		dial = (&net.Dialer{}).DialContext
	}
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return progressConn{Conn: c, touch: touch}, nil
	}
}
