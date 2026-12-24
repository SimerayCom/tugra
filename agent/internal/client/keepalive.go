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
//   - frameTimeout 4 s: how long ONE data frame may take to leave. The WebSocket library holds its frame lock for the whole
//     frame and gives an incoming ping only 5 s to get the lock for its pong, so a frame slower than that makes the pong
//     fail and the reader exit with no explanation. A frame is sized (sendChunk) to take one second at minLinkRate; a link
//     that needs more than frameTimeout for it is far below the supported rate and the session ends with that as its cause.
//   - writeTimeout 15 s: how long a write may make NO progress (and how long a best-effort message waits for the write
//     slot); a stalled socket is closed after it, while a large message that keeps draining is never cut (see sender).
type keepaliveSettings struct {
	pingEvery, idleTimeout, checkEvery, writeTimeout, frameTimeout time.Duration
}

// keepalive is read ONCE at the start of a session (runOnce), never while one runs, so tests can shrink it between
// sessions without racing the goroutines of a running one.
var keepalive = keepaliveSettings{
	pingEvery:    15 * time.Second,
	idleTimeout:  45 * time.Second,
	checkEvery:   5 * time.Second,
	writeTimeout: 15 * time.Second,
	frameTimeout: 4 * time.Second,
}

// liveness records when the hub last sent us anything (monotonic clock).
type liveness struct {
	base time.Time
	last atomic.Int64 // time.Since(base) of the last inbound frame
	dead atomic.Pointer[error]
	ping atomic.Pointer[pingTry] // the latest ping of ours
}

// pingTry is one ping; err and took are written before done closes.
type pingTry struct {
	done chan struct{}
	err  error
	took time.Duration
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

// endWait bounds how long a session that is ending waits for the goroutine that knows why. The socket is closed by then, so
// that goroutine is on its way out.
const endWait = time.Second

// ended turns the error the socket reader stopped with into the reason the session ends. Only a close frame or a connection
// that broke is reported as closed by the hub: the agent closes the socket too (a ping or a pong that could not be written
// in time, a message it cannot read), and blaming the hub for that sends whoever reads the log to the wrong machine.
func (l *liveness) ended(readErr error) error {
	if d := l.deadErr(); d != nil {
		return d
	}
	if readErr == nil {
		return errors.New("connection closed by hub")
	}
	var netErr net.Error
	switch {
	case errors.Is(readErr, net.ErrClosed):
		// Closed on this side with no recorded cause: the library does that when a control frame cannot be written in time.
		if p := l.ping.Load(); p != nil {
			select {
			case <-p.done:
				if errors.Is(p.err, context.DeadlineExceeded) {
					l.fail(fmt.Errorf("hub link stalled: a ping could not be sent in %s; reconnecting: %w", p.took.Round(time.Millisecond), p.err))
					return l.deadErr()
				}
			case <-time.After(endWait):
			}
		}
	case websocket.CloseStatus(readErr) != -1, errors.Is(readErr, io.EOF), errors.Is(readErr, io.ErrUnexpectedEOF),
		errors.As(readErr, &netErr) && !errors.Is(readErr, context.DeadlineExceeded):
		// The code or network error tells a hub that closed the socket from a proxy or network path that dropped it.
		return fmt.Errorf("connection closed by hub: %w", readErr)
	}
	return fmt.Errorf("hub connection ended by the agent: %w", readErr)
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
		prev := l.ping.Load() // finished: only one ping runs at a time
		try := &pingTry{done: make(chan struct{})}
		l.ping.Store(try)
		go func() {
			defer pinging.Store(false)
			defer close(try.done)
			pctx, cancel := context.WithTimeout(ctx, ka.pingEvery)
			defer cancel()
			// The pong (or any other frame) is what the idle check reads; a failed ping needs no handling here. Its write
			// is bounded by pctx, so a blocked one closes the socket instead of leaking; ended reads the result to say so.
			start := time.Now()
			try.err = conn.Ping(pctx)
			try.took = time.Since(start)
			// A ping that finds the socket already closed says nothing new. When the one before it could not be written in
			// time, that is what closed the socket, and the reader may not have looked yet: keep that result.
			if errors.Is(try.err, net.ErrClosed) && prev != nil && errors.Is(prev.err, context.DeadlineExceeded) {
				try.err, try.took = prev.err, prev.took
			}
		}()
	}
}

// minLinkRate is the slowest uplink (bytes per second) the agent is built to serve while the hub keeps pinging it. Data goes
// out in frames of one second's worth at that rate (sendChunk), so a frame never holds the library's frame lock — and with
// it the automatic pong to a hub ping — for anywhere near the library's 5 s pong budget; links down to a quarter of this
// rate still fit inside frameTimeout. Below that the session ends with an explicit cause (see sender.write), never with a
// silent pong failure. A large message goes out as many such frames, so control frames are interleaved between them.
const minLinkRate = 4 << 10

const sendChunk = minLinkRate

// errSlotBusy means a best-effort message was dropped because the write slot stayed taken for a whole write timeout. It
// says nothing about the socket's health: callers skip the message (metrics and heartbeats are periodic anyway).
var errSlotBusy = errors.New("send skipped: the write slot is busy")

// sender serializes the session's writes on one socket.
//
// A write's deadline is about PROGRESS, not total time. Progress is measured in BYTES leaving the process (the dialed
// connection reports every write, see trackConn), so a frame that is still draining counts as alive; a write that moves no
// byte for writeTimeout records the cause and then closes the socket (the library closes the connection when a write's
// context ends), so a large message that drains slowly but steadily completes and a stalled one ends the session. The wait for the slot is separate:
// best-effort messages give up after writeTimeout (errSlotBusy, socket untouched); important ones (results, replies)
// wait for the slot as long as the session lives — every holder is itself bounded by the progress rule, so that wait
// ends when the holder finishes or the socket is closed.
type sender struct {
	ctx  context.Context
	conn *websocket.Conn
	ka   keepaliveSettings
	fail func(error) // records why the session is being torn down (first cause wins)
	sem  chan struct{}
	// out is when a byte last left the socket. The dialed connection feeds it; completed chunks feed it too, so a sender
	// over a connection that is not tracked (tests) still measures progress.
	out *liveness
}

func newSender(ctx context.Context, conn *websocket.Conn, ka keepaliveSettings, fail func(error)) *sender {
	if fail == nil {
		fail = func(error) {}
	}
	return &sender{ctx: ctx, conn: conn, ka: ka, fail: fail, sem: make(chan struct{}, 1), out: newLiveness()}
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
	var why atomic.Pointer[error] // what the monitor judged, if it aborted the write
	var frameStart atomic.Int64   // UnixNano when the frame being written began; 0 between frames
	s.out.touch()
	finished := make(chan struct{})
	defer close(finished)
	go func() {
		tick := s.ka.writeTimeout / 4
		if s.ka.frameTimeout > 0 {
			tick = min(tick, s.ka.frameTimeout/4)
		}
		t := time.NewTicker(max(tick, 5*time.Millisecond))
		defer t.Stop()
		for {
			select {
			case <-finished:
				return
			case <-t.C:
			}
			var cause error
			if st := frameStart.Load(); s.ka.frameTimeout > 0 && st != 0 && time.Since(time.Unix(0, st)) >= s.ka.frameTimeout {
				cause = fmt.Errorf("hub link too slow: one %d-byte frame needed more than %s (the supported minimum is %d bytes/s, and a ping could not be answered meanwhile); reconnecting",
					sendChunk, s.ka.frameTimeout, minLinkRate)
			} else if s.out.idle() >= s.ka.writeTimeout {
				cause = fmt.Errorf("hub write stalled: no byte written for %s; reconnecting", s.ka.writeTimeout)
			}
			if cause == nil {
				continue
			}
			// Record why BEFORE aborting: the abort wakes the reader, and the cause must already be there to win that race.
			s.fail(cause)
			why.Store(&cause)
			cancel()
			return
		}
	}()
	w, err := s.conn.Writer(wctx, websocket.MessageText)
	for off := 0; err == nil && off < len(b); {
		n := min(sendChunk, len(b)-off)
		frameStart.Store(time.Now().UnixNano())
		_, err = w.Write(b[off : off+n])
		frameStart.Store(0)
		if err == nil {
			off += n
			s.out.touch()
		}
	}
	if err == nil {
		// The final frame flushes what the library still buffers, under the same frame lock — the same deadline applies.
		frameStart.Store(time.Now().UnixNano())
		err = w.Close()
		frameStart.Store(0)
	}
	if c := why.Load(); err != nil && c != nil {
		err = fmt.Errorf("%w: %v", *c, err)
	}
	return err
}

// readJSON is wsjson.Read that also reports progress: touch is called when a message starts and for every chunk of it,
// so a large message still arriving over a slow link is not mistaken for silence. The library passes a
// message that the connection cut off at a frame boundary on as a complete one: JSON that just stops is that case, not a bad message.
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
		if err.Error() == "unexpected end of JSON input" { // encoding/json has no typed error for it
			_ = conn.CloseNow()
			return fmt.Errorf("connection ended inside a message: %w", io.ErrUnexpectedEOF)
		}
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

// progressConn reports every byte that crosses the raw connection, in both directions. Liveness is judged here, below the
// WebSocket frame reader and writer: one large frame trickling in over a slow link keeps the path demonstrably alive even
// though the frame (and the pong queued behind it) completes later than the idle window, and a large frame draining out
// slowly is progress rather than a stall.
type progressConn struct {
	net.Conn
	onRead, onWrite func()
}

func (p progressConn) Read(b []byte) (int, error) {
	n, err := p.Conn.Read(b)
	if n > 0 && p.onRead != nil {
		p.onRead()
	}
	return n, err
}

// writePiece is the granularity of outbound progress: a blocking write of a whole frame only reports once ALL of it was
// accepted, so it is handed to the socket in pieces and every accepted piece counts.
const writePiece = 4 << 10

func (p progressConn) Write(b []byte) (int, error) {
	if p.onWrite == nil {
		return p.Conn.Write(b)
	}
	total := 0
	for len(b) > 0 {
		n, err := p.Conn.Write(b[:min(writePiece, len(b))])
		total += n
		if n > 0 {
			p.onWrite()
		}
		if err != nil {
			return total, err
		}
		b = b[n:]
	}
	return total, nil
}

// testConnHook lets a test stand between the agent and its raw connection (to make one kind of write hang). Nil in production.
var testConnHook func(net.Conn) net.Conn

// trackConn makes every connection the client dials report its inbound and outbound bytes.
func trackConn(hc *http.Client, onRead, onWrite func()) {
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
		if testConnHook != nil {
			c = testConnHook(c)
		}
		return progressConn{Conn: c, onRead: onRead, onWrite: onWrite}, nil
	}
}
