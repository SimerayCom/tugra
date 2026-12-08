package client

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/config"
	"github.com/SimerayCom/tugra/agent/internal/keys"
	"github.com/SimerayCom/tugra/agent/internal/protocol"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// shrinkKeepalive scales the liveness windows down so a test covers several of them in a couple of seconds.
func shrinkKeepalive(t *testing.T) {
	t.Helper()
	p, i, c, w := keepalivePingEvery, keepaliveIdleTimeout, keepaliveCheckEvery, writeTimeout
	keepalivePingEvery, keepaliveIdleTimeout, keepaliveCheckEvery, writeTimeout = 150*time.Millisecond, 600*time.Millisecond, 50*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { keepalivePingEvery, keepaliveIdleTimeout, keepaliveCheckEvery, writeTimeout = p, i, c, w })
}

// liveHub authenticates the agent as "s1" and then either keeps reading (a healthy hub: the library answers pings and
// pongs by itself while a read is in progress) or stops reading and writing entirely while holding the TCP connection
// open — what a half-open connection looks like from the agent's side.
func liveHub(t *testing.T, k hubKeys, silent bool) string {
	t.Helper()
	release := make(chan struct{})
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
		if err := wsjson.Read(ctx, c, &first); err != nil {
			return
		}
		reply := map[string]any{"type": "auth_ok", "serverId": "s1", "hubKey": k.spki, "capabilities": []string{"deploy"}}
		if hn, _ := first["hubNonce"].(string); hn != "" {
			reply["hubProof"] = k.sign(protocol.CanonicalHubProof(nonce, hn))
		}
		_ = wsjson.Write(ctx, c, reply)
		if silent {
			<-release // never read again, never write again, never close
			return
		}
		for {
			var m map[string]any
			if err := wsjson.Read(ctx, c, &m); err != nil {
				return
			}
		}
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	return "ws" + strings.TrimPrefix(srv.URL, "http") + "/agent"
}

type sessionResult struct {
	err   error
	after time.Duration
}

// startSession runs one agent session against url in the background. It reports when the handshake finished (ready) and
// how the session ended.
func startSession(t *testing.T, url string, k hubKeys) (ready *atomic.Bool, done chan sessionResult, cancel context.CancelFunc) {
	t.Helper()
	st, _ := pinnedStore(t, k, true)
	ready = &atomic.Bool{}
	done = make(chan sessionResult, 1)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	start := time.Now()
	go func() {
		err := runOnce(ctx, config.Config{HubURL: url}, keys.New(), st, func() { ready.Store(true) }, false)
		done <- sessionResult{err, time.Since(start)}
	}()
	return ready, done, cancel
}

// The bug: after a network interruption the hub's side was dropped by its keepalive sweep but the agent's socket stayed
// "open" forever (no error, no data), so the session never returned and nothing reconnected. A silent hub must end the
// session within the idle window so the supervisor can reconnect.
func TestHalfOpenHubEndsSession(t *testing.T) {
	shrinkKeepalive(t)
	k := newHubKeys(t)
	ready, done, _ := startSession(t, liveHub(t, k, true), k)
	select {
	case r := <-done:
		if !ready.Load() {
			t.Fatalf("the session never reached the handshake: %v", r.err)
		}
		if r.err == nil || !strings.Contains(r.err.Error(), "unresponsive") {
			t.Fatalf("want an 'unresponsive' error, got %v", r.err)
		}
		if r.after < keepaliveIdleTimeout {
			t.Fatalf("torn down after %v, before the %v idle window", r.after, keepaliveIdleTimeout)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a silent (half-open) hub never ended the session")
	}
}

// An idle but healthy connection (the hub says nothing; only our pings and its pongs flow) must NOT be torn down, even
// across many idle windows — otherwise every quiet agent would flap.
func TestHealthyIdleConnectionIsNotTornDown(t *testing.T) {
	shrinkKeepalive(t)
	k := newHubKeys(t)
	ready, done, cancel := startSession(t, liveHub(t, k, false), k)
	select {
	case r := <-done:
		t.Fatalf("a healthy idle session ended after %v: %v", r.after, r.err)
	case <-time.After(5 * keepaliveIdleTimeout):
	}
	if !ready.Load() {
		t.Fatal("the session never reached the handshake")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("the session did not stop on context cancel")
	}
}

// A write the peer never drains (full send buffer on a dead path) must fail within writeTimeout and close the socket,
// not block forever holding the write lock.
func TestStuckWriteIsBounded(t *testing.T) {
	shrinkKeepalive(t)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		<-release // accepts, then never reads
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	payload := map[string]string{"x": strings.Repeat("a", 4<<20)}
	errc := make(chan error, 1)
	go func() {
		for {
			if err := writeJSON(context.Background(), conn, payload); err != nil {
				errc <- err
				return
			}
		}
	}()
	select {
	case err := <-errc:
		if err == nil {
			t.Fatal("want a write error")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("a stuck write was never bounded")
	}
	// The socket is closed, so a following write fails at once instead of waiting for another timeout.
	t0 := time.Now()
	if err := writeJSON(context.Background(), conn, map[string]string{"a": "b"}); err == nil || time.Since(t0) > writeTimeout/2 {
		t.Fatalf("write after a timed-out write: err=%v after %v", err, time.Since(t0))
	}
}
