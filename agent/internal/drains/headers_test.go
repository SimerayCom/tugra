package drains

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

func TestCustomHeadersAreSentAndNeverRedirectedElsewhere(t *testing.T) {
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	defer other.Close()
	var got atomic.Value
	var redirect atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.Store(r.Header.Get("Api-Key") + "|" + r.Header.Get("Content-Type"))
		if redirect.Load() {
			http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
		}
	}))
	defer srv.Close()
	for _, egress := range []string{"", "any"} {
		redirect.Store(false)
		s, err := newSender(protocol.DrainCfg{ID: "d1", Type: "otlp", Endpoint: srv.URL, Egress: egress,
			Headers: map[string]string{"Api-Key": "k-secret", "content-type": "text/plain"}}, "srv1")
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Send(context.Background(), []LogLine{{Container: "c", Message: "m"}}); err != nil {
			t.Fatal(err)
		}
		if got.Load() != "k-secret|application/json" {
			t.Fatalf("egress %q: headers %v", egress, got.Load())
		}
		redirect.Store(true)
		err = s.Send(context.Background(), []LogLine{{Container: "c", Message: "m"}})
		if err == nil || strings.Contains(classifyErr(err).Error(), "k-secret") || !classifyErr(err).permanent {
			t.Fatalf("egress %q: a redirect to another host must fail the delivery: %v", egress, err)
		}
		s.Close()
	}
	if elsewhere.Load() != 0 {
		t.Fatalf("the other host was called %d times", elsewhere.Load())
	}
}

// A server-wide drain with custom headers must not reach a metadata address: those services ask for a header first.
func TestCustomHeadersDrainRefusesMetadataAddress(t *testing.T) {
	s, err := newSender(protocol.DrainCfg{ID: "d1", Type: "http", Endpoint: "http://169.254.169.254/latest",
		Headers: map[string]string{"Metadata-Flavor": "x"}}, "srv1")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := s.Send(ctx, []LogLine{{Container: "c", Message: "m"}}); err == nil || classifyErr(err).class != errPolicy {
		t.Fatalf("got %v, want a refusal by the egress policy", err)
	}
}
