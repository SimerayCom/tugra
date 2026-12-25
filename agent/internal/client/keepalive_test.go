package client

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/config"
	"github.com/SimerayCom/tugra/agent/internal/endpoints"
	"github.com/SimerayCom/tugra/agent/internal/keys"
	"github.com/SimerayCom/tugra/agent/internal/protocol"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// shrinkKeepalive scales the liveness windows down so a test covers several of them in a few seconds. The proportions are the
// real ones (15/45/15 s), and not smaller: writing a ping may take pingEvery at most, or the library closes the socket, so at
// 200 ms a busy machine that paused the test for a moment ended a healthy session. A session reads the settings once when it
// starts, so the test must join every session it started before the restore runs (startSession's cleanup does; cleanups run
// last-in first-out).
func shrinkKeepalive(t *testing.T) keepaliveSettings {
	t.Helper()
	old := keepalive
	keepalive = keepaliveSettings{pingEvery: time.Second, idleTimeout: 3 * time.Second, checkEvery: 50 * time.Millisecond, writeTimeout: time.Second}
	t.Cleanup(func() { keepalive = old })
	return keepalive
}

type hubMode int

const (
	hubHealthy  hubMode = iota // keeps reading (the library answers pings/pongs while a read is in progress), says nothing
	hubSilent                  // authenticates, then never reads or writes again while holding TCP open: a half-open connection
	hubDeaf                    // never reads, but keeps sending (so the agent sees a live hub) — its sends can only back up
	hubQueue                   // healthy hub that pings and asks for command_state three times
	hubBurst                   // healthy hub that pings and asks for command_state 250 times at once
	hubBigFrame                // healthy hub that sends one very large message right after auth
	hubTerm                    // healthy hub that opens a terminal session and floods its stdin, pinging the agent in between
)

type liveHub struct {
	url      string
	accepted atomic.Int32
	pongsOK  atomic.Int32 // hubQueue: pings the agent answered
	stMu     sync.Mutex
	states   []string // hubQueue: reqIds of the command_state replies, in arrival order
	termExit chan struct{}
	blocked  chan error    // hubTerm: every ping sent behind input that waits for the blocked shell was answered (nil), or why not
	flooded  chan error    // hubTerm: the same for the pings behind the input that is more than the session may queue
	shellUp  chan struct{} // hubTerm: the shell printed its marker (raw mode on, about to exec a process that never reads)
	sig      func(string) string
}

// newLiveHub starts a hub that authenticates any agent as "s1".
func newLiveHub(t *testing.T, k hubKeys, mode hubMode) *liveHub {
	t.Helper()
	h := &liveHub{termExit: make(chan struct{}, 1), blocked: make(chan error, 1), flooded: make(chan error, 1), shellUp: make(chan struct{}), sig: k.sign}
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		c.SetReadLimit(1 << 20)
		h.accepted.Add(1)
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		const nonce = "challenge-1"
		_ = wsjson.Write(ctx, c, map[string]any{"type": "challenge", "nonce": nonce})
		var first map[string]any
		if err := wsjson.Read(ctx, c, &first); err != nil {
			return
		}
		reply := map[string]any{"type": "auth_ok", "serverId": "s1", "hubKey": k.spki, "capabilities": []string{"deploy", "terminal"}}
		if hn, _ := first["hubNonce"].(string); hn != "" {
			reply["hubProof"] = k.sign(protocol.CanonicalHubProof(nonce, hn))
		}
		_ = wsjson.Write(ctx, c, reply)
		switch mode {
		case hubSilent:
			<-release
		case hubDeaf:
			h.startTerm(ctx, c, "exec yes\n") // output the agent can never deliver: its writes back up
			for {
				select {
				case <-release:
					return
				case <-time.After(50 * time.Millisecond):
					if wsjson.Write(ctx, c, map[string]any{"type": "noop"}) != nil {
						return
					}
				}
			}
		case hubQueue:
			go func() {
				for ctx.Err() == nil {
					pctx, pcancel := context.WithTimeout(ctx, 3*time.Second)
					if c.Ping(pctx) == nil {
						h.pongsOK.Add(1)
					}
					pcancel()
					time.Sleep(100 * time.Millisecond)
				}
			}()
			go func() {
				time.Sleep(500 * time.Millisecond)
				for _, id := range []string{"r1", "r2", "r3"} {
					_ = wsjson.Write(ctx, c, map[string]any{"type": "command_status", "reqId": id, "sig": h.sig(protocol.CanonicalCommandStatus(id))})
					time.Sleep(200 * time.Millisecond)
				}
			}()
			for {
				var m map[string]any
				if err := wsjson.Read(ctx, c, &m); err != nil {
					return
				}
				if m["type"] == "command_state" {
					h.stMu.Lock()
					h.states = append(h.states, fmt.Sprint(m["reqId"]))
					h.stMu.Unlock()
				}
			}
		case hubBurst:
			go func() {
				for ctx.Err() == nil {
					pctx, pcancel := context.WithTimeout(ctx, 3*time.Second)
					_ = c.Ping(pctx)
					pcancel()
					time.Sleep(100 * time.Millisecond)
				}
			}()
			go func() {
				time.Sleep(500 * time.Millisecond)
				for i := 0; i < 250; i++ {
					id := fmt.Sprintf("r%03d", i)
					_ = wsjson.Write(ctx, c, map[string]any{"type": "command_status", "reqId": id, "sig": h.sig(protocol.CanonicalCommandStatus(id))})
				}
			}()
			for {
				var m map[string]any
				if err := wsjson.Read(ctx, c, &m); err != nil {
					return
				}
				if m["type"] == "command_state" {
					h.stMu.Lock()
					h.states = append(h.states, fmt.Sprint(m["reqId"])+":"+fmt.Sprint(m["state"]))
					h.stMu.Unlock()
				}
			}
		case hubBigFrame:
			_ = wsjson.Write(ctx, c, map[string]any{"type": "noop", "pad": strings.Repeat("p", 360<<10)})
			for {
				var m map[string]any
				if err := wsjson.Read(ctx, c, &m); err != nil {
					return
				}
			}
		case hubHealthy:
			for {
				var m map[string]any
				if err := wsjson.Read(ctx, c, &m); err != nil {
					return
				}
			}
		case hubTerm:
			go func() { // read everything the agent sends (needed for pongs to be processed), note the shell marker and the session's end
				var seen strings.Builder
				marked := false
				for {
					var m map[string]any
					if err := wsjson.Read(ctx, c, &m); err != nil {
						return
					}
					if d, _ := m["data"].(string); m["type"] == "term_output" && !marked {
						if b, err := base64.StdEncoding.DecodeString(d); err == nil {
							seen.Write(b)
						}
						if strings.Contains(seen.String(), "READY-42") { // computed by the shell: never part of the echoed command
							marked = true
							close(h.shellUp)
						}
					}
					if m["type"] == "term_exit" {
						select {
						case h.termExit <- struct{}{}:
						default:
						}
					}
				}
			}()
			h.startTerm(ctx, c, "stty raw -echo; echo READY-$((40+2)); exec sleep 600\n") // a foreground process that never reads stdin...
			select {
			case <-h.shellUp:
			case <-ctx.Done():
				return
			}
			// ...then its stdin, and pings behind it. The agent reads the socket in order, so an answered ping is proof that it got
			// past all of the input before it; how long that takes is the machine's business.
			step := func(chunks, size int) error {
				chunk := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", size)))
				for i := 0; i < chunks; i++ {
					if err := wsjson.Write(ctx, c, map[string]any{"type": "term_input", "sessionId": "t1", "data": chunk}); err != nil {
						return err
					}
				}
				for i := 1; i <= 5; i++ {
					if err := c.Ping(ctx); err != nil {
						return fmt.Errorf("ping %d of 5: %w", i, err)
					}
				}
				return nil
			}
			h.blocked <- step(900, 5<<10)  // the PTY takes a few KB; the rest fits the queue, so the session lives on with its input blocked
			h.flooded <- step(80, 256<<10) // 20 MB more: over the limit
			<-release
		}
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	h.url = "ws" + strings.TrimPrefix(srv.URL, "http") + "/agent"
	return h
}

// startTerm opens a signed terminal session "t1" (a host shell) and types one line into it.
func (h *liveHub) startTerm(ctx context.Context, c *websocket.Conn, line string) {
	h.startTermID(ctx, c, "t1", line)
}

func (h *liveHub) startTermID(ctx context.Context, c *websocket.Conn, id, line string) {
	_ = wsjson.Write(ctx, c, map[string]any{"type": "term_start", "sessionId": id, "target": "", "cols": 80, "rows": 24,
		"capability": "terminal", "sig": h.sig(protocol.CanonicalTermStart(id, "", 80, 24, "terminal"))})
	_ = wsjson.Write(ctx, c, map[string]any{"type": "term_input", "sessionId": id, "data": base64.StdEncoding.EncodeToString([]byte(line))})
}

type sessionResult struct {
	err   error
	after time.Duration
}

// startSession runs one agent session against url in the background and joins it (and so every goroutine that read the
// settings) when the test ends.
func startSession(t *testing.T, url string, k hubKeys) (ready chan struct{}, done chan sessionResult, cancel context.CancelFunc) {
	t.Helper()
	st, _ := pinnedStore(t, k, true)
	ready = make(chan struct{})
	done = make(chan sessionResult, 1)
	ctx, cancel := context.WithCancel(context.Background())
	start := time.Now()
	var once atomic.Bool
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		err := runOnce(ctx, config.Config{HubURL: url}, keys.New(), st, func() {
			if once.CompareAndSwap(false, true) {
				close(ready)
			}
		}, false)
		done <- sessionResult{err, time.Since(start)}
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-finished:
		case <-time.After(10 * time.Second):
			t.Error("the session did not stop when its context was cancelled")
		}
	})
	return ready, done, cancel
}

func waitReady(t *testing.T, ready chan struct{}) {
	t.Helper()
	select {
	case <-ready:
	case <-time.After(10 * time.Second):
		t.Fatal("the session never reached the handshake")
	}
}

// The bug: after a network interruption the hub's side was dropped by its keepalive sweep but the agent's socket stayed
// "open" forever (no error, no data), so the session never returned and nothing reconnected. A silent hub must end the
// session within the idle window so the supervisor can reconnect — and report the idle reason, not the read error the
// abort caused.
func TestHalfOpenHubEndsSession(t *testing.T) {
	ka := shrinkKeepalive(t)
	k := newHubKeys(t)
	ready, done, _ := startSession(t, newLiveHub(t, k, hubSilent).url, k)
	waitReady(t, ready)
	select {
	case r := <-done:
		if r.err == nil || !strings.Contains(r.err.Error(), "unresponsive") {
			t.Fatalf("want an 'unresponsive' error, got %v", r.err)
		}
		if r.after < ka.idleTimeout {
			t.Fatalf("torn down after %v, before the %v idle window", r.after, ka.idleTimeout)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("a silent (half-open) hub never ended the session")
	}
}

// An idle but healthy connection (the hub says nothing; only our pings and its pongs flow) must NOT be torn down, even
// across many idle windows — otherwise every quiet agent would flap. The observation starts once authenticated.
func TestHealthyIdleConnectionIsNotTornDown(t *testing.T) {
	ka := shrinkKeepalive(t)
	k := newHubKeys(t)
	ready, done, _ := startSession(t, newLiveHub(t, k, hubHealthy).url, k)
	waitReady(t, ready)
	select {
	case r := <-done:
		t.Fatalf("a healthy idle session ended after %v: %v", r.after, r.err)
	case <-time.After(3 * ka.idleTimeout):
	}
}

// The supervisor must dial again after a half-open session is torn down: this is what actually restores the agent.
func TestHalfOpenSessionIsRedialedBySupervise(t *testing.T) {
	ka := shrinkKeepalive(t)
	k := newHubKeys(t)
	hub := newLiveHub(t, k, hubSilent)
	st, _ := pinnedStore(t, k, true)
	mgr, err := endpoints.Open("", endpoints.Endpoint{URL: hub.url}, true)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var waits []time.Duration
	wait := func(_ context.Context, d time.Duration) {
		waits = append(waits, d)
		if hub.accepted.Load() >= 2 && len(waits) >= 2 {
			cancel() // two sessions dialed and the second one was torn down as well
		}
	}
	start := time.Now()
	superviseWith(ctx, config.Config{}, keys.New(), st, mgr, Run, wait)
	if hub.accepted.Load() < 2 {
		t.Fatalf("the hub saw %d connection(s); the supervisor never redialed after the half-open teardown", hub.accepted.Load())
	}
	if len(waits) == 0 || waits[0] != time.Second {
		t.Fatalf("waits = %v; the first reconnect after an established session waits 1s", waits)
	}
	if time.Since(start) < ka.idleTimeout {
		t.Fatalf("finished in %v, before even one idle window", time.Since(start))
	}
}

// A shell that stops reading its stdin (a foreground process ignoring the terminal) fills the PTY buffer. That must not
// block the goroutine that serves the hub socket: pings keep being answered, the connection stays up, and only that one
// session is ended, clearly (term_exit), when its input backs up.
func TestBlockedTerminalInputDoesNotStallTheConnection(t *testing.T) {
	// The real proportions again, but wide: a reader stuck behind the terminal is still caught by the idle window, a machine
	// that pauses the test is not taken for one.
	old := keepalive
	keepalive = keepaliveSettings{pingEvery: 5 * time.Second, idleTimeout: 15 * time.Second, checkEvery: 50 * time.Millisecond, writeTimeout: 5 * time.Second}
	t.Cleanup(func() { keepalive = old })
	k := newHubKeys(t)
	hub := newLiveHub(t, k, hubTerm)
	ready, done, _ := startSession(t, hub.url, k)
	waitReady(t, ready)
	const patience = 90 * time.Second // only a failure takes this long
	answered := func(c chan error, when string) {
		t.Helper()
		select {
		case err := <-c:
			if err != nil {
				t.Fatalf("a ping sent %s was not answered: the socket reader is stuck behind the terminal: %v", when, err)
			}
		case r := <-done:
			t.Fatalf("the session ended %s (%v after start): %v", when, r.after, r.err)
		case <-time.After(patience):
			t.Fatalf("the pings sent %s are still unanswered: the socket reader is stuck behind the terminal", when)
		}
	}
	answered(hub.blocked, "while a terminal's input was blocked")
	select {
	case <-hub.termExit:
		t.Fatal("the terminal was ended although its waiting input fits the queue")
	default:
	}
	answered(hub.flooded, "after a terminal's input backed up")
	select {
	case <-hub.termExit:
	case r := <-done:
		t.Fatalf("the whole session ended, not only the terminal whose input backed up: %v", r.err)
	case <-time.After(patience):
		t.Fatal("the session whose input backed up was never ended (no term_exit)")
	}
	select {
	case r := <-done:
		t.Fatalf("the session ended with the terminal: %v", r.err)
	default:
	}
}

// A hub that is alive but stops reading (a congested path) backs up every agent write. The write deadline must end the
// session through the real send path — the idle watchdog cannot, because the hub keeps talking.
func TestStalledWritesEndTheSessionThroughSend(t *testing.T) {
	shrinkKeepalive(t)
	k := newHubKeys(t)
	ready, done, _ := startSession(t, newLiveHub(t, k, hubDeaf).url, k)
	waitReady(t, ready)
	select {
	case r := <-done:
		if r.err == nil || !strings.Contains(r.err.Error(), "write stalled") {
			t.Fatalf("want the write-stall teardown (the hub was still talking), got %v", r.err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("stalled writes never ended the session: send is not time-bounded")
	}
}

// The watchdog stores its reason BEFORE it aborts the socket and has aborted it by the time it returns, so a session that
// waits for it neither masks the reason with the read error nor closes gracefully on a dead socket.
func TestWatchRecordsReasonThenAbortsAndJoins(t *testing.T) {
	ka := keepaliveSettings{pingEvery: 20 * time.Millisecond, idleTimeout: 150 * time.Millisecond, checkEvery: 10 * time.Millisecond, writeTimeout: time.Second}
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		<-release // never reads, never answers
	}))
	defer srv.Close()
	defer close(release)
	conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	l := newLiveness()
	readErr := make(chan error, 1)
	go func() {
		_, _, err := conn.Read(context.Background())
		if l.deadErr() == nil {
			err = context.Canceled // the read ended before the reason was recorded: the abort could mask it
		}
		readErr <- err
	}()
	l.watch(context.Background(), conn, ka)
	if l.deadErr() == nil {
		t.Fatal("watch returned without recording why")
	}
	if err := conn.Write(context.Background(), websocket.MessageText, []byte("x")); err == nil {
		t.Fatal("watch returned before the socket was aborted")
	}
	select {
	case err := <-readErr:
		if err == context.Canceled {
			t.Fatal("the read failed before the idle reason was recorded")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the read never ended")
	}
}

// The slot wait is bounded for best-effort messages and never mistaken for a dead socket: a heartbeat that cannot get the
// slot is skipped (errSlotBusy) and the connection stays usable. An important message keeps waiting for the slot but sees
// cancellation, and a write that stops making progress is recorded as the stall that ended the session.
func TestSendSlotWaitAndStallPolicy(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		<-release // never reads
	}))
	defer srv.Close()
	defer close(release)
	dial := func() *websocket.Conn {
		conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.CloseNow() })
		return conn
	}
	ka := keepaliveSettings{writeTimeout: 300 * time.Millisecond}

	conn := dial()
	s := newSender(context.Background(), conn, ka, nil)
	s.sem <- struct{}{} // a writer that is busy (and making progress)
	t0 := time.Now()
	if err := s.sendBestEffort(map[string]string{"a": "b"}); !errors.Is(err, errSlotBusy) || time.Since(t0) > 3*time.Second {
		t.Fatalf("best-effort send behind a busy slot: err=%v after %v (want errSlotBusy soon)", err, time.Since(t0))
	}
	<-s.sem
	if err := s.send(map[string]string{"a": "b"}); err != nil {
		t.Fatalf("the skipped message must not have damaged the socket: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	s2 := newSender(ctx, dial(), keepaliveSettings{writeTimeout: time.Minute}, nil)
	s2.sem <- struct{}{}
	go func() { time.Sleep(100 * time.Millisecond); cancel() }()
	t0 = time.Now()
	if err := s2.send(map[string]string{"a": "b"}); err == nil || time.Since(t0) > 3*time.Second {
		t.Fatalf("send waiting for the slot ignored cancellation: err=%v after %v", err, time.Since(t0))
	}

	// Prompt means: judged soon after the last progress, and send returns soon after that. Encoding the message and filling
	// the socket buffers come before the stall and take as long as the machine needs.
	type stall struct {
		cause error
		quiet time.Duration // since the last progress, when the stall was judged
		at    time.Time
	}
	var failed atomic.Pointer[stall]
	var s3 *sender
	s3 = newSender(context.Background(), dial(), ka, func(err error) {
		failed.CompareAndSwap(nil, &stall{cause: err, quiet: s3.out.idle(), at: time.Now()})
	})
	big := map[string]string{"x": strings.Repeat("a", 48<<20)} // more than any socket buffer: the write must stall
	err := s3.send(big)
	returned := time.Now()
	if err == nil || !strings.Contains(err.Error(), "write stalled") {
		t.Fatalf("stalled write: err=%v (want a 'write stalled' error)", err)
	}
	f := failed.Load()
	if f == nil || !strings.Contains(f.cause.Error(), "write stalled") {
		t.Fatalf("the stall was not recorded as the cause: %v", f)
	}
	if f.quiet > 5*time.Second || returned.Sub(f.at) > 5*time.Second {
		t.Fatalf("the stall was judged %v after the last progress and send returned %v later (want both prompt)", f.quiet, returned.Sub(f.at))
	}
}

// A large result that drains slowly but steadily (a congested uplink, a busy hub) must finish: the write deadline is about
// progress, not about the total time of the message. Only a write that stops making progress ends the connection.
func TestSlowButProgressingLargeWriteKeepsTheConnection(t *testing.T) {
	ka := keepaliveSettings{writeTimeout: 3 * time.Second} // wide enough that a busy machine pausing the test is not a stall
	got := make(chan int, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		c.SetReadLimit(64 << 20)
		_, rd, err := c.Reader(r.Context())
		if err != nil {
			return
		}
		buf := make([]byte, 256<<10)
		total := 0
		since := 0
		for { // ~5 MB/s: longer than the write timeout for the whole message, well inside it per chunk
			n, err := rd.Read(buf)
			total += n
			if since += n; since >= len(buf) {
				since = 0
				time.Sleep(50 * time.Millisecond)
			}
			if err != nil {
				break
			}
		}
		got <- total
	}))
	t.Cleanup(srv.Close)
	conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	s := newTestSender(context.Background(), conn, ka)
	start := time.Now()
	if err := s.send(map[string]string{"x": strings.Repeat("a", 48<<20)}); err != nil {
		t.Fatalf("a slow but progressing write was cut after %v: %v", time.Since(start), err)
	}
	if time.Since(start) <= ka.writeTimeout {
		t.Skipf("the write finished in %v, inside the write timeout: nothing was proven (socket buffers swallowed it)", time.Since(start))
	}
	select {
	case n := <-got:
		if n < 48<<20 {
			t.Fatalf("the hub received %d bytes, want the whole message", n)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the hub never received the whole message")
	}
}

// newTestSender builds a sender the way a session does.
func newTestSender(ctx context.Context, conn *websocket.Conn, ka keepaliveSettings) *sender {
	return newSender(ctx, conn, ka, nil)
}

// throttleProxy relays TCP to target but delivers the target's bytes to the client slowly (2 KB per 40 ms, ~50 KB/s).
func throttleProxy(t *testing.T, target string) string { return throttledRelay(t, target, false) }

// throttledRelay relays TCP to target, slowing one direction to ~50 KB/s: the target's bytes towards the client, or (with
// uplink) the client's bytes towards the target.
func throttledRelay(t *testing.T, target string, uplink bool) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				b, err := net.Dial("tcp", target)
				if err != nil {
					return
				}
				defer b.Close()
				relay := func(dst, src net.Conn, slow bool) {
					buf := make([]byte, 2<<10)
					for {
						n, err := src.Read(buf)
						if n > 0 {
							if _, werr := dst.Write(buf[:n]); werr != nil {
								return
							}
							if slow {
								time.Sleep(40 * time.Millisecond)
							}
						}
						if err != nil {
							return
						}
					}
				}
				go func() { relay(b, c, uplink); b.Close(); c.Close() }()
				relay(c, b, !uplink)
			}()
		}
	}()
	return ln.Addr().String()
}

// One large frame trickling in over a slow link is a hub that IS talking: bytes keep arriving, so the watchdog must not
// call it silent just because the frame (and the pong queued behind it) takes longer than the idle window to complete.
func TestSlowInboundFrameIsNotSilence(t *testing.T) {
	ka := shrinkKeepalive(t)
	k := newHubKeys(t)
	hub := newLiveHub(t, k, hubBigFrame)
	proxy := throttleProxy(t, strings.TrimSuffix(strings.TrimPrefix(hub.url, "ws://"), "/agent"))
	ready, done, _ := startSession(t, "ws://"+proxy+"/agent", k)
	waitReady(t, ready)
	select {
	case r := <-done:
		t.Fatalf("the session ended %v in while a large frame was still arriving: %v", r.after, r.err)
	case <-time.After(3 * ka.idleTimeout): // the 360 KB frame needs ~7 s at 50 KB/s, longer than two 3 s idle windows
	}
}

// The socket reader is finished — not merely told to stop — when the session returns, so the supervisor never redials
// while an old reader could still run a handler against shared state.
func TestSessionReaderIsJoinedBeforeReturn(t *testing.T) {
	shrinkKeepalive(t)
	k := newHubKeys(t)
	for i := 0; i < 3; i++ {
		ready, done, _ := startSession(t, newLiveHub(t, k, hubSilent).url, k)
		waitReady(t, ready)
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("the session never ended")
		}
		buf := make([]byte, 1<<20)
		if dump := string(buf[:runtime.Stack(buf, true)]); strings.Contains(dump, "client.readJSON(") {
			t.Fatalf("the session returned while its socket reader was still running:\n%s", dump)
		}
	}
}

// slowRig is a sender over a link that moves one byte per perByte, with a hub that pings every 50 ms and keeps reading.
type slowRig struct {
	s       *sender
	pongs   *atomic.Int32
	readErr chan error // the agent-side reader (it answers the hub's pings) ended with this
	failed  *atomic.Pointer[error]
}

func newSlowRig(t *testing.T, perByte time.Duration, ka keepaliveSettings) *slowRig {
	t.Helper()
	return newLinkRig(t, func(c net.Conn) net.Conn { return newSlowWriteConn(c, perByte) }, nil, ka)
}

// newLinkRig is the rig over the link that wrap makes; onPing sees every hub ping as the agent receives it.
func newLinkRig(t *testing.T, wrap func(net.Conn) net.Conn, onPing func(), ka keepaliveSettings) *slowRig {
	t.Helper()
	pongs := &atomic.Int32{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		c.SetReadLimit(64 << 20)
		ctx := r.Context()
		go func() { // the hub keeps pinging, so it must also keep reading to see the pongs
			for ctx.Err() == nil {
				pctx, cancel := context.WithTimeout(ctx, 6*time.Second)
				if c.Ping(pctx) == nil {
					pongs.Add(1)
				}
				cancel()
				time.Sleep(50 * time.Millisecond)
			}
		}()
		for {
			_, rd, err := c.Reader(ctx)
			if err != nil {
				return
			}
			_, _ = io.Copy(io.Discard, rd)
		}
	}))
	t.Cleanup(srv.Close)

	out := newLiveness()
	httpc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return wrap(c), nil
	}}}
	trackConn(httpc, nil, out.touch)
	conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), &websocket.DialOptions{HTTPClient: httpc, OnPingReceived: func(context.Context, []byte) bool {
		if onPing != nil {
			onPing()
		}
		return true
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	conn.SetReadLimit(1 << 20)
	readErr := make(chan error, 1)
	go func() { // the agent's reader: answers the hub's pings
		for {
			if _, _, err := conn.Read(context.Background()); err != nil {
				readErr <- err
				return
			}
		}
	}()
	failed := &atomic.Pointer[error]{}
	s := newSender(context.Background(), conn, ka, func(err error) { failed.CompareAndSwap(nil, &err) })
	s.out = out
	return &slowRig{s: s, pongs: pongs, readErr: readErr, failed: failed}
}

// A frame that drains slowly but steadily is progress. Progress is counted in bytes at the connection (see progressConn),
// not per completed Write: here a 64 KB message takes ~1.6 s to leave while the stall budget is 1 s, yet a byte moves every
// ~100 ms (the budget is ten times that, so a busy machine that pauses the test for a moment is not a stall). Meanwhile the hub pings: our pongs are written between the frames and must get through.
func TestSlowFrameDrainIsProgressNotAStall(t *testing.T) {
	r := newSlowRig(t, 25*time.Microsecond, keepaliveSettings{writeTimeout: time.Second}) // ~40 KB/s
	start := time.Now()
	for i := 0; i < 3; i++ {
		if err := r.s.send(map[string]string{"x": strings.Repeat("a", 64<<10)}); err != nil {
			t.Fatalf("message %d: a slowly draining but progressing write was treated as stalled after %v: %v", i, time.Since(start), err)
		}
	}
	if r.pongs.Load() < 3 {
		t.Fatalf("only %d pongs reached the hub during %v of slow sending", r.pongs.Load(), time.Since(start))
	}
}

// At a link far slower than a healthy one (2 KiB/s, half the supported minimum) one frame takes ~2 s: the hub's pings are
// answered between frames, well inside the library's 5 s pong budget, and the upload completes. With frames big enough to
// take longer than that budget, the pong would fail and the reader would die silently. The link's time is counted in the
// bytes that leave while a pong waits, not by the clock: a busy machine makes everything later, but no pong wait for more bytes.
func TestSlowLinkFrameSizeKeepsPingsAnswered(t *testing.T) {
	if got := time.Duration(sendChunk) * time.Second / minLinkRate; got != time.Second {
		t.Fatalf("a frame takes %v at the minimum rate, want exactly one second", got)
	}
	const pongBudget = 5 * time.Second // the library's
	link := &busyLink{done: make(chan struct{})}
	r := newLinkRig(t, func(c net.Conn) net.Conn { link.Conn = c; return link }, func() { link.pings.Add(1) }, keepaliveSettings{writeTimeout: 30 * time.Second, frameTimeout: 30 * time.Second})
	if err := r.s.send(map[string]string{"x": strings.Repeat("a", 12<<10)}); err != nil { // three full frames and a rest
		t.Fatalf("a slow but progressing upload failed: %v", err)
	}
	pongs, bytes := link.result()
	if pongs < 3 {
		t.Fatalf("only %d pongs left during an upload of three frames, each of which kept one waiting", pongs)
	}
	if wait := time.Duration(bytes) * time.Second / 2048; wait > pongBudget/2 || wait >= keepalive.frameTimeout {
		t.Fatalf("a pong waited for %d bytes, %v at 2 KiB/s: want it well inside the %v budget and the frame deadline of %v", bytes, wait, pongBudget, keepalive.frameTimeout)
	}
	for deadline := time.After(30 * time.Second); r.pongs.Load() < 3; {
		select {
		case err := <-r.readErr:
			t.Fatalf("the reader died while the slow upload ran (a ping's pong missed its deadline?): %v", err)
		case <-deadline:
			t.Fatalf("only %d of %d pongs reached the hub", r.pongs.Load(), pongs)
		case <-time.After(5 * time.Millisecond):
		}
	}
	select {
	case err := <-r.readErr:
		t.Fatalf("the reader died while the slow upload ran (a ping's pong missed its deadline?): %v", err)
	default:
	}
}

// busyLink is a link on which a hub ping arrives during every piece of data: the piece has left only once the pong for that ping
// waits for its turn. It counts the bytes that leave while one pong waits.
type busyLink struct {
	net.Conn
	pings atomic.Int32 // pings the agent received
	done  chan struct{}
	once  sync.Once

	mu           sync.Mutex
	answered     int32 // pongs that had to wait for data and have left since
	behind, most int
}

func (l *busyLink) result() (pongs int32, most int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.answered, l.most
}

func (l *busyLink) Write(b []byte) (int, error) {
	if len(b) >= 1<<10 { // a piece of data; a control frame and the rest of a message are far smaller
		if err := l.awaitWaitingPong(); err != nil {
			return 0, err
		}
	}
	l.mu.Lock()
	switch {
	case len(b) >= 1<<10:
		l.behind += len(b)
		l.most = max(l.most, l.behind)
	case l.behind > 0:
		l.behind = 0
		l.answered++
	}
	l.mu.Unlock()
	return l.Conn.Write(b)
}

// awaitWaitingPong returns when a goroutine is parked on the frame lock to write a control frame: the writer of the data holds
// that lock now, so the control frame is next.
func (l *busyLink) awaitWaitingPong() error {
	buf := make([]byte, 1<<20)
	for deadline := time.After(20 * time.Second); ; {
		if l.pings.Load() > 0 {
			for _, g := range strings.Split(string(buf[:runtime.Stack(buf, true)]), "\n\n") {
				if head, _, _ := strings.Cut(g, "\n"); strings.Contains(head, "[select") && strings.Contains(g, ").handleControl(") && strings.Contains(g, ").writeControl(") {
					return nil
				}
			}
		}
		select {
		case <-l.done:
			return net.ErrClosed
		case <-deadline:
			return errors.New("no pong ever waited for this link")
		case <-time.After(time.Millisecond):
		}
	}
}

func (l *busyLink) Close() error {
	l.once.Do(func() { close(l.done) })
	return l.Conn.Close()
}

// The frame and stall deadlines are per frame: a message whose frames each fit them is sent, however long the whole of it takes.
// The deadlines are far wider than a frame, so a machine that pauses the test is not taken for a slow link.
func TestDeadlinesArePerFrameNotPerMessage(t *testing.T) {
	const deadline = 10 * time.Second
	r := newSlowRig(t, 100*time.Microsecond, keepaliveSettings{writeTimeout: deadline, frameTimeout: deadline}) // ~0.4 s for 4 KiB
	start := time.Now()
	if err := r.s.send(map[string]string{"x": strings.Repeat("a", 140<<10)}); err != nil {
		t.Fatalf("a slow but progressing upload failed after %v: %v", time.Since(start), err)
	}
	if took := time.Since(start); took <= deadline {
		t.Fatalf("the upload took %v, no longer than one frame may: nothing was proven", took)
	}
	select {
	case err := <-r.readErr:
		t.Fatalf("the reader died while the slow upload ran (a ping's pong missed its deadline?): %v", err)
	default:
	}
	if r.pongs.Load() < 3 {
		t.Fatalf("only %d pongs reached the hub during %v of slow sending", r.pongs.Load(), time.Since(start))
	}
}

// A link far below the supported rate (one frame needs longer than frameTimeout) ends the session with that as the stated
// cause — before a hub ping's pong can fail silently.
func TestFarBelowMinimumLinkEndsWithAClearCause(t *testing.T) {
	r := newSlowRig(t, time.Second/512, keepaliveSettings{writeTimeout: 5 * time.Second, frameTimeout: 1500 * time.Millisecond}) // 512 B/s
	t0 := time.Now()
	err := r.s.send(map[string]string{"x": strings.Repeat("a", 12<<10)})
	if err == nil || !strings.Contains(err.Error(), "link too slow") || time.Since(t0) > 5*time.Second {
		t.Fatalf("err=%v after %v, want a prompt 'link too slow' error", err, time.Since(t0))
	}
	if f := r.failed.Load(); f == nil || !strings.Contains((*f).Error(), "link too slow") {
		t.Fatalf("the cause was not recorded: %v", f)
	}
}

// The final flush of a message (w.Close writes the last frame and flushes what the library still buffers, under the frame lock)
// is held to the same frame deadline: a short message that is entirely buffered until finalization must not be able to hold up
// the pong for a hub ping past the budget just because the link backs up right there.
func TestFinalFlushIsHeldToTheFrameDeadline(t *testing.T) {
	r := newSlowRig(t, time.Millisecond, keepaliveSettings{writeTimeout: 10 * time.Second, frameTimeout: time.Second}) // ~1 KB/s
	t0 := time.Now()
	err := r.s.send(map[string]string{"x": strings.Repeat("a", 3000)}) // < 4 KiB: buffered, flushed only by Close
	if err == nil || !strings.Contains(err.Error(), "link too slow") || time.Since(t0) > 2500*time.Millisecond {
		t.Fatalf("err=%v after %v, want 'link too slow' from the final flush within ~1 s", err, time.Since(t0))
	}
}

// slowWriteConn takes perByte per byte written: a link of fixed speed with no buffering. Closing it ends a write in progress.
type slowWriteConn struct {
	net.Conn
	perByte time.Duration
	done    chan struct{}
	once    *sync.Once
}

func newSlowWriteConn(c net.Conn, perByte time.Duration) slowWriteConn {
	return slowWriteConn{Conn: c, perByte: perByte, done: make(chan struct{}), once: new(sync.Once)}
}

func (c slowWriteConn) Write(b []byte) (int, error) {
	select {
	case <-time.After(time.Duration(len(b)) * c.perByte):
	case <-c.done:
		return 0, net.ErrClosed
	}
	return c.Conn.Write(b)
}

func (c slowWriteConn) Close() error {
	c.once.Do(func() { close(c.done) })
	return c.Conn.Close()
}

// A burst of lookups while a large result holds the write slot must not disconnect a healthy session or lose replies: past the
// admission limit the agent answers "busy" at once (queued like any other reply), everything is answered in order, and the
// session stays up.
func TestReplyBurstIsAdmittedThenAnsweredBusy(t *testing.T) {
	ka := shrinkKeepalive(t)
	testSenderHook = func(s *sender) {
		s.sem <- struct{}{}
		go func() { time.Sleep(2 * ka.idleTimeout); <-s.sem }()
	}
	t.Cleanup(func() { testSenderHook = nil })
	k := newHubKeys(t)
	hub := newLiveHub(t, k, hubBurst)
	ready, done, _ := startSession(t, hub.url, k)
	waitReady(t, ready)
	deadline := time.Now().Add(20 * time.Second)
	for {
		hub.stMu.Lock()
		got := append([]string(nil), hub.states...)
		hub.stMu.Unlock()
		if len(got) >= 250 {
			busy := 0
			for i, s := range got {
				if want := fmt.Sprintf("r%03d:", i); len(s) < len(want) || s[:len(want)] != want {
					t.Fatalf("reply %d = %q, want it in request order (%s...)", i, s, want)
				}
				if s[len(s)-4:] == "busy" {
					busy++
				}
			}
			if busy != 250-outboxAdmit {
				t.Fatalf("%d busy answers, want %d (admission closes after %d waiting replies)", busy, 250-outboxAdmit, outboxAdmit)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d of 250 lookups were answered", len(got))
		}
		select {
		case r := <-done:
			t.Fatalf("the session ended during a reply burst: %v", r.err)
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// Replies the socket reader originates (here command_state) go through a bounded ordered queue: while another writer holds
// the write slot for longer than the idle window, the reader keeps draining the socket — pings stay answered, the session
// stays up — and the queued replies arrive, in order, once the slot frees.
func TestReaderRepliesDoNotBlockTheSocketReader(t *testing.T) {
	ka := shrinkKeepalive(t)
	hold := 3 * ka.idleTimeout
	testSenderHook = func(s *sender) {
		s.sem <- struct{}{} // a large result that is draining (and holding the slot) for longer than the idle window
		go func() { time.Sleep(hold); <-s.sem }()
	}
	t.Cleanup(func() { testSenderHook = nil })
	k := newHubKeys(t)
	hub := newLiveHub(t, k, hubQueue)
	ready, done, _ := startSession(t, hub.url, k)
	waitReady(t, ready)
	select {
	case r := <-done:
		t.Fatalf("the session ended %v in while a large result held the write slot: %v", r.after, r.err)
	case <-time.After(hold - 500*time.Millisecond):
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		hub.stMu.Lock()
		got := strings.Join(hub.states, ",")
		hub.stMu.Unlock()
		if got == "r1,r2,r3" {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("command_state replies = %q, want r1,r2,r3 in order", got)
		}
		select {
		case r := <-done:
			t.Fatalf("the session ended before the replies arrived: %v", r.err)
		case <-time.After(100 * time.Millisecond):
		}
	}
}
