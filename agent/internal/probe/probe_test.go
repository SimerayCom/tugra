package probe

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func args(over map[string]string) string {
	m := map[string]string{"kind": "http", "target": "https://shop.example.com/", "method": "GET", "timeoutMs": "2000", "redirects": "5", "insecure": "false", "own": ""}
	for k, v := range over {
		if v == "-" {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// The same list the hub's isPublicIp is tested with: both sides have to agree on what a public address is.
func TestOnlyPublicAddresses(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "public-addresses.json"))
	if err != nil {
		t.Fatal(err)
	}
	var list struct {
		Public    []string `json:"public"`
		NotPublic []string `json:"notPublic"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Public) == 0 || len(list.NotPublic) == 0 {
		t.Fatal("the list is empty")
	}
	for _, s := range list.Public {
		if !isPublic(netip.MustParseAddr(s)) {
			t.Errorf("%s is public", s)
		}
	}
	for _, s := range list.NotPublic {
		if isPublic(netip.MustParseAddr(s)) {
			t.Errorf("%s is not public", s)
		}
	}
}

func TestOneInternalAddressRefusesTheWholeName(t *testing.T) {
	public, internal := netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.0.0.5")
	if err := allowed([]netip.Addr{public, internal}, nil); !errors.Is(err, errBlocked) {
		t.Fatalf("got %v", err)
	}
	if err := allowed([]netip.Addr{public}, nil); err != nil {
		t.Fatalf("got %v", err)
	}
	if err := allowed([]netip.Addr{netip.MustParseAddr("::ffff:93.184.216.34")}, []netip.Addr{public}); !errors.Is(err, errOwn) {
		t.Fatalf("the server's own address: %v", err)
	}
}

func TestArgumentsOutsideTheRuleAreRefused(t *testing.T) {
	if _, err := parse(args(nil)); err != nil {
		t.Fatal(err)
	}
	if _, err := parse(args(map[string]string{"kind": "tcp", "target": "db.example.com:5432", "method": ""})); err != nil {
		t.Fatal(err)
	}
	for name, over := range map[string]map[string]string{
		"another scheme":    {"target": "file:///etc/passwd"},
		"a login":           {"target": "https://user:secret@example.com/"},
		"no host":           {"target": "https:///x"},
		"another method":    {"method": "POST"},
		"a method for tcp":  {"kind": "tcp", "target": "example.com:80"},
		"no port":           {"kind": "tcp", "target": "example.com", "method": ""},
		"port 0":            {"kind": "tcp", "target": "example.com:0", "method": ""},
		"another kind":      {"kind": "udp"},
		"no time":           {"timeoutMs": "0"},
		"a time with signs": {"timeoutMs": "+2000"},
		"too long a time":   {"timeoutMs": "600000"},
		"many redirects":    {"redirects": "21"},
		"insecure":          {"insecure": "yes"},
		"own":               {"own": "example.com"},
		"one missing":       {"own": "-"},
		"one too many":      {"header": "x"},
	} {
		if _, err := parse(args(over)); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

// Addresses of this machine are refused by the real rule, before anything is sent.
func TestTheRealRuleDoesNotReachThisMachine(t *testing.T) {
	hit := false
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit = true }))
	defer srv.Close()
	for _, a := range []string{args(map[string]string{"target": srv.URL}), args(map[string]string{"kind": "tcp", "method": "", "target": strings.TrimPrefix(srv.URL, "http://")})} {
		out, err := Run(context.Background(), a)
		if err != nil || !strings.Contains(out, `"code":"blocked"`) {
			t.Fatalf("%s %v", out, err)
		}
	}
	if hit {
		t.Fatal("a request was sent")
	}
}

// here is a prober that takes the test server's address for a public one, under the name shop.example.com.
func here() prober {
	return prober{
		resolve: func(_ context.Context, host string) ([]netip.Addr, error) {
			switch host {
			case "shop.example.com":
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			case "inside.example.com":
				return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil
			}
			return nil, errors.New("unknown")
		},
		allow: func(addrs, _ []netip.Addr) error {
			for _, a := range addrs {
				if !a.IsLoopback() {
					return errBlocked
				}
			}
			return nil
		},
	}
}

func TestWhatAnAnswerSays(t *testing.T) {
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":"):]
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("private words")) })
	mux.HandleFunc("/broken", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) })
	mux.HandleFunc("/noroute", func(w http.ResponseWriter, r *http.Request) { http.Error(w, "404 page not found", 404) })
	mux.HandleFunc("/missing", func(w http.ResponseWriter, r *http.Request) { http.Error(w, "no such article", 404) })
	mux.HandleFunc("/moved", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/ok", 302) })
	mux.HandleFunc("/loop", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/loop", 302) })
	mux.HandleFunc("/inside", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "http://inside.example.com/", 302) })
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	})
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed := ":" + strconv.Itoa(free.Addr().(*net.TCPAddr).Port)
	_ = free.Close()

	base := "http://shop.example.com" + port
	for _, c := range []struct {
		name string
		r    request
		want Answer
	}{
		{"an answer", request{kind: "http", method: "GET", target: base + "/ok", redirects: 5}, Answer{Code: "ok", Status: 200}},
		{"a bad status is an answer", request{kind: "http", method: "GET", target: base + "/broken", redirects: 5}, Answer{Code: "ok", Status: 503}},
		{"no app behind the proxy", request{kind: "http", method: "GET", target: base + "/noroute", redirects: 5}, Answer{Code: "ok", Status: 404, NoRoute: true}},
		{"the app's own 404", request{kind: "http", method: "GET", target: base + "/missing", redirects: 5}, Answer{Code: "ok", Status: 404}},
		{"a redirect", request{kind: "http", method: "GET", target: base + "/moved", redirects: 5}, Answer{Code: "ok", Status: 200}},
		{"a redirect that is not followed", request{kind: "http", method: "GET", target: base + "/moved"}, Answer{Code: "ok", Status: 302}},
		{"redirects without an end", request{kind: "http", method: "GET", target: base + "/loop", redirects: 3}, Answer{Code: "redirects"}},
		{"a redirect into the network", request{kind: "http", method: "GET", target: base + "/inside", redirects: 5}, Answer{Code: "blocked"}},
		{"no answer in time", request{kind: "http", method: "GET", target: base + "/slow", redirects: 5, timeout: 300 * time.Millisecond}, Answer{Code: "timeout"}},
		{"tls where there is none", request{kind: "http", method: "GET", target: "https://shop.example.com" + port + "/ok"}, Answer{Code: "failed"}},
		{"an unknown name", request{kind: "http", method: "GET", target: "http://nowhere.example.com/"}, Answer{Code: "dns"}},
		{"an open port", request{kind: "tcp", target: "shop.example.com" + port}, Answer{Code: "ok"}},
		{"a closed port", request{kind: "tcp", target: "shop.example.com" + closed}, Answer{Code: "refused"}},
		{"an internal port", request{kind: "tcp", target: "inside.example.com:22"}, Answer{Code: "blocked"}},
	} {
		if c.r.timeout == 0 {
			c.r.timeout = 5 * time.Second
		}
		got := here().probe(context.Background(), c.r)
		got.Ms = 0
		if got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestAnUnknownCertificate(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()
	target := "https://shop.example.com" + srv.URL[strings.LastIndex(srv.URL, ":"):]
	r := request{kind: "http", method: "GET", target: target, timeout: 5 * time.Second}
	if got := here().probe(context.Background(), r); got.Code != "tls" {
		t.Fatalf("%+v", got)
	}
	r.insecure = true
	if got := here().probe(context.Background(), r); got.Code != "ok" {
		t.Fatalf("%+v", got)
	}
}

func TestThereIsALimitOfItsOwn(t *testing.T) {
	var l limiter
	now := time.Unix(1_000_000, 0)
	for range maxAtOnce {
		if !l.enter(now) {
			t.Fatal("refused too early")
		}
	}
	if l.enter(now) {
		t.Fatal("more at once than allowed")
	}
	for range maxAtOnce {
		l.leave()
	}
	n := maxAtOnce
	for l.enter(now) {
		l.leave()
		n++
	}
	if n != maxPerMinute {
		t.Fatalf("%d in a minute", n)
	}
	if !l.enter(now.Add(time.Minute)) {
		t.Fatal("the next minute is a new one")
	}
}
