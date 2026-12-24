package client

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// First byte of a masked, final control frame as it leaves the socket.
const (
	wirePing = 0x89
	wirePong = 0x8A
)

// stuckConn is a link on which one kind of control frame never leaves: its write blocks until the connection is closed,
// which is what a full socket buffer looks like to the agent.
type stuckConn struct {
	net.Conn
	frame  byte
	closed chan struct{}
	once   sync.Once
	// lateRead is how long the reader takes to notice that the connection failed (a busy machine).
	lateRead time.Duration
}

func (c *stuckConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err != nil {
		time.Sleep(c.lateRead)
	}
	return n, err
}

func (c *stuckConn) Write(b []byte) (int, error) {
	if bytes.HasPrefix(b, []byte{c.frame}) {
		<-c.closed
		return 0, net.ErrClosed
	}
	return c.Conn.Write(b)
}

func (c *stuckConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func stickFrame(t *testing.T, frame byte) {
	t.Helper()
	testConnHook = func(c net.Conn) net.Conn { return &stuckConn{Conn: c, frame: frame, closed: make(chan struct{})} }
	t.Cleanup(func() { testConnHook = nil })
}

// endingHub authenticates the agent, lets it settle and then runs end on the connection.
func endingHub(t *testing.T, k hubKeys, end func(ctx context.Context, c *websocket.Conn)) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := r.Context()
		const nonce = "challenge-1"
		_ = wsjson.Write(ctx, c, map[string]any{"type": "challenge", "nonce": nonce})
		var first map[string]any
		if wsjson.Read(ctx, c, &first) != nil {
			return
		}
		reply := map[string]any{"type": "auth_ok", "serverId": "s1", "hubKey": k.spki, "capabilities": []string{"deploy"}}
		if hn, _ := first["hubNonce"].(string); hn != "" {
			reply["hubProof"] = k.sign(protocol.CanonicalHubProof(nonce, hn))
		}
		_ = wsjson.Write(ctx, c, reply)
		end(ctx, c)
	}))
	t.Cleanup(srv.Close)
	return "ws" + strings.TrimPrefix(srv.URL, "http") + "/agent"
}

func sessionEndOf(t *testing.T, url string, k hubKeys) string {
	t.Helper()
	ready, done, _ := startSession(t, url, k)
	waitReady(t, ready)
	select {
	case r := <-done:
		if r.err == nil {
			t.Fatal("the session ended without a reason")
		}
		return r.err.Error()
	case <-time.After(20 * time.Second):
		t.Fatal("the session never ended")
		return ""
	}
}

// The library closes the socket when a ping cannot be written in time. The hub did nothing: the reason must name the ping,
// not the read error that closing the socket caused, and never blame the hub.
func TestUnsentPingIsTheReasonTheSessionEnded(t *testing.T) {
	shrinkKeepalive(t)
	keepalive.idleTimeout, keepalive.writeTimeout = time.Minute, time.Minute // only the ping can end this session
	stickFrame(t, wirePing)
	k := newHubKeys(t)
	got := sessionEndOf(t, newLiveHub(t, k, hubHealthy).url, k)
	if strings.Contains(got, "closed by hub") || !strings.Contains(got, "a ping could not be sent") {
		t.Fatalf("reason = %q, want the unsent ping", got)
	}
}

// The next ping is due as soon as the unsent one gave up, and it finds the socket closed. A reader that is slow to notice must
// still name the ping that could not be sent.
func TestUnsentPingIsTheReasonWhenTheReaderNoticesLate(t *testing.T) {
	ka := shrinkKeepalive(t)
	keepalive.idleTimeout, keepalive.writeTimeout = time.Minute, time.Minute
	testConnHook = func(c net.Conn) net.Conn {
		return &stuckConn{Conn: c, frame: wirePing, closed: make(chan struct{}), lateRead: 6 * ka.checkEvery}
	}
	t.Cleanup(func() { testConnHook = nil })
	k := newHubKeys(t)
	got := sessionEndOf(t, newLiveHub(t, k, hubHealthy).url, k)
	if strings.Contains(got, "closed by hub") || !strings.Contains(got, "a ping could not be sent") {
		t.Fatalf("reason = %q, want the unsent ping", got)
	}
}

// The same on the other path: the hub's ping is answered by the library inside the read, so the reader itself fails.
func TestUnsentPongIsTheReasonTheSessionEnded(t *testing.T) {
	shrinkKeepalive(t)
	keepalive.idleTimeout, keepalive.writeTimeout = time.Minute, time.Minute // only the pong can end this session
	stickFrame(t, wirePong)
	k := newHubKeys(t)
	got := sessionEndOf(t, endingHub(t, k, func(ctx context.Context, c *websocket.Conn) {
		go func() { _ = c.Ping(ctx) }()
		var m map[string]any
		for wsjson.Read(ctx, c, &m) == nil {
		}
	}), k)
	if strings.Contains(got, "closed by hub") || !strings.Contains(got, "opPong") {
		t.Fatalf("reason = %q, want the unsent pong", got)
	}
}

// A message the agent cannot parse makes the AGENT close the socket.
func TestUnreadableMessageIsNotBlamedOnAHubClose(t *testing.T) {
	k := newHubKeys(t)
	got := sessionEndOf(t, endingHub(t, k, func(ctx context.Context, c *websocket.Conn) {
		_ = c.Write(ctx, websocket.MessageText, []byte("{not json"))
		_, _, _ = c.Read(ctx)
	}), k)
	if strings.Contains(got, "closed by hub") || !strings.Contains(got, "unmarshal") {
		t.Fatalf("reason = %q, want the unreadable message", got)
	}
}

// What the hub (or the path to it) really closed is still reported as such, with the close code when there is one.
func TestHubCloseIsStillReportedAsOne(t *testing.T) {
	for name, tc := range map[string]struct {
		end  func(ctx context.Context, c *websocket.Conn)
		want string
	}{
		"close frame": {func(_ context.Context, c *websocket.Conn) { _ = c.Close(websocket.StatusGoingAway, "restarting") }, "StatusGoingAway"},
		"cut inside a message": {func(ctx context.Context, c *websocket.Conn) {
			w, err := c.Writer(ctx, websocket.MessageText)
			if err == nil {
				_, _ = w.Write([]byte(strings.Repeat(" ", 64<<10) + `{"type":`)) // more than the hub's write buffer, and no final frame
			}
			_ = c.CloseNow()
		}, "inside a message"},
		"dropped socket": {func(_ context.Context, c *websocket.Conn) { _ = c.CloseNow() }, ""},
	} {
		t.Run(name, func(t *testing.T) {
			k := newHubKeys(t)
			got := sessionEndOf(t, endingHub(t, k, tc.end), k)
			if !strings.Contains(got, "connection closed by hub") || !strings.Contains(got, tc.want) {
				t.Fatalf("reason = %q, want a hub close (%s)", got, tc.want)
			}
		})
	}
}

// Over TLS a proxy can end the connection properly in the middle of a message; that is no bad message either.
func TestMessageCutOffOverTLSIsAnEndedConnection(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		m, err := c.Writer(r.Context(), websocket.MessageText)
		if err == nil {
			_, _ = m.Write([]byte(strings.Repeat(" ", 64<<10) + `{"type":`))
		}
		_ = c.CloseNow() // sends close_notify
	}))
	defer srv.Close()
	conn, _, err := websocket.Dial(context.Background(), "wss"+strings.TrimPrefix(srv.URL, "https"), &websocket.DialOptions{HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	conn.SetReadLimit(1 << 20)
	var m map[string]any
	got := newLiveness().ended(readJSON(context.Background(), conn, &m, func() {})).Error()
	if !strings.Contains(got, "connection closed by hub") || !strings.Contains(got, "inside a message") {
		t.Fatalf("reason = %q, want a connection that ended inside a message", got)
	}
}
