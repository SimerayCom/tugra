package drains

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// Vectors "post-vanilla" and "post-x-www-form-urlencoded" of AWS's Signature Version 4 test suite
// (awslabs/aws-c-auth, tests/aws-signing-test-suite/v4).
func TestSignV4PublishedVectors(t *testing.T) {
	at := time.Date(2015, 8, 30, 12, 36, 0, 0, time.UTC)
	sign := func(body string, headers map[string]string) string {
		req, err := http.NewRequest(http.MethodPost, "https://example.amazonaws.com/", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		signV4(req, []byte(body), "AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "us-east-1", "service", at)
		return req.Header.Get("Authorization")
	}
	const cred = "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders="
	if got, want := sign("", nil), cred+"host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"; got != want {
		t.Errorf("post-vanilla:\n got %s\nwant %s", got, want)
	}
	got := sign("Param1=value1", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded", "Content-Length": "13",
		"X-Amz-Content-Sha256": "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e",
	})
	want := cred + "content-length;content-type;host;x-amz-content-sha256;x-amz-date, Signature=d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b"
	if got != want {
		t.Errorf("post-x-www-form-urlencoded:\n got %s\nwant %s", got, want)
	}
}

type cwCall struct {
	action, auth, stream, group, contentType string
	events                                   []cwEvent
}

// cwServer is a CloudWatch Logs stand-in: answer(action, n) returns the status and body of the n-th call (from 1).
func cwServer(t *testing.T, answer func(action string, n int) (int, string)) (*httptest.Server, func() []cwCall) {
	var mu sync.Mutex
	var calls []cwCall
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body struct {
			Group  string    `json:"logGroupName"`
			Stream string    `json:"logStreamName"`
			Events []cwEvent `json:"logEvents"`
		}
		_ = json.Unmarshal(raw, &body)
		action := strings.TrimPrefix(r.Header.Get("X-Amz-Target"), "Logs_20140328.")
		mu.Lock()
		calls = append(calls, cwCall{action, r.Header.Get("Authorization"), body.Stream, body.Group, r.Header.Get("Content-Type"), body.Events})
		n := len(calls)
		mu.Unlock()
		code, out := answer(action, n)
		w.WriteHeader(code)
		_, _ = io.WriteString(w, out)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []cwCall { mu.Lock(); defer mu.Unlock(); return append([]cwCall(nil), calls...) }
}

func cwCfg(endpoint string) protocol.DrainCfg {
	return protocol.DrainCfg{ID: "d1", Type: "cloudwatch", Endpoint: endpoint, Token: "s3cr3t-key", Host: "web-01", Egress: "any",
		Options: &protocol.DrainOptions{Region: "eu-west-1", LogGroup: "/tugra/prod", AccessKeyID: "AKIDEXAMPLE"}}
}

func cwSend(t *testing.T, cfg protocol.DrainCfg, lines []LogLine) (Sender, error) {
	s, err := newSender(cfg, "srv1")
	if err != nil {
		t.Fatalf("newSender: %v", err)
	}
	t.Cleanup(s.Close)
	return s, s.Send(context.Background(), lines)
}

func errType(k string) string { return `{"__type":"` + k + `","message":"x"}` }

func TestCloudWatchCreatesTheMissingStreamOnce(t *testing.T) {
	srv, calls := cwServer(t, func(_ string, n int) (int, string) {
		if n == 1 {
			return 400, errType("ResourceNotFoundException")
		}
		return 200, "{}"
	})
	late, early := time.UnixMilli(2000), time.UnixMilli(1000)
	_, err := cwSend(t, cwCfg(srv.URL), []LogLine{{Container: "tugra_a:1", Message: "second", TS: late}, {Container: "tugra_a:1", Message: "", TS: early}})
	if err != nil {
		t.Fatal(err)
	}
	got := calls()
	if len(got) != 3 || got[0].action != "PutLogEvents" || got[1].action != "CreateLogStream" || got[2].action != "PutLogEvents" {
		t.Fatalf("calls: %+v", got)
	}
	c := got[2]
	if c.group != "/tugra/prod" || c.stream != "web-01/tugra_a-1" || c.contentType != "application/x-amz-json-1.1" {
		t.Fatalf("request: %+v", c)
	}
	if len(c.events) != 2 || c.events[0].Timestamp != 1000 || c.events[0].Message != " " || c.events[1].Message != "second" {
		t.Fatalf("events must be chronological and non-empty: %+v", c.events)
	}
	if !strings.HasPrefix(c.auth, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/") || !strings.Contains(c.auth, "/eu-west-1/logs/aws4_request") || strings.Contains(c.auth, "s3cr3t-key") {
		t.Fatalf("authorization: %s", c.auth)
	}
}

func TestCloudWatchErrorClasses(t *testing.T) {
	cases := []struct {
		name  string
		code  int
		kind  string
		calls int
		class string
	}{
		{"throttling retries", 400, "ThrottlingException", maxAttempts, errHTTP},
		{"server error retries", 503, "ServiceUnavailableException", maxAttempts, errHTTP},
		{"bad key is permanent", 400, "com.amazonaws.logs#UnrecognizedClientException", 1, errAuth},
		{"denied is permanent", 403, "AccessDeniedException", 1, errAuth},
		{"bad request is permanent", 400, "InvalidParameterException", 1, errHTTP},
		{"missing group: one put, one create", 400, "ResourceNotFoundException", 2, errConfig},
		{"redirect is not followed", 307, "", 1, errHTTP},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv, calls := cwServer(t, func(string, int) (int, string) { return c.code, errType(c.kind) })
			_, err := cwSend(t, cwCfg(srv.URL), []LogLine{{Container: "tugra_a", Message: "m"}})
			var de *drainErr
			if !errors.As(err, &de) || de.class != c.class {
				t.Fatalf("error %v, want class %s", err, c.class)
			}
			if strings.Contains(err.Error(), "s3cr3t") {
				t.Fatalf("secret in error: %v", err)
			}
			if n := len(calls()); n != c.calls {
				t.Fatalf("%d calls, want %d", n, c.calls)
			}
		})
	}
}

func TestCloudWatchCountsRejectedEvents(t *testing.T) {
	srv, _ := cwServer(t, func(string, int) (int, string) {
		return 200, `{"rejectedLogEventsInfo":{"tooOldLogEventEndIndex":1,"tooNewLogEventStartIndex":2}}`
	})
	s, err := cwSend(t, cwCfg(srv.URL), []LogLine{{Container: "c", Message: "a"}, {Container: "c", Message: "b"}, {Container: "c", Message: "c"}})
	if err != nil {
		t.Fatal(err)
	}
	if dropped, _ := s.(lossReporter).takeLoss(); dropped != 2 {
		t.Fatalf("dropped = %d, want 2", dropped)
	}
}

func TestCloudWatchBatchLimits(t *testing.T) {
	big := cwMessage(strings.Repeat("é", cwMaxBatchBytes))
	if len(big)+cwEventOverhead > cwMaxBatchBytes || !utf8.ValidString(big) {
		t.Fatalf("event of %d bytes", len(big))
	}
	if got := cwMessage("a\xffb"); got != "a\uFFFDb" {
		t.Fatalf("invalid UTF-8: %q", got)
	}
	half := strings.Repeat("x", cwMaxBatchBytes/2-cwEventOverhead)
	if n := len(cwBatches([]cwEvent{{1, half}, {2, half}})); n != 1 {
		t.Fatalf("exactly the byte limit: %d batches", n)
	}
	if n := len(cwBatches([]cwEvent{{1, half}, {2, half}, {3, "y"}})); n != 2 {
		t.Fatalf("over the byte limit: %d batches", n)
	}
	if n := len(cwBatches(make([]cwEvent, cwMaxBatchEvents+1))); n != 2 {
		t.Fatalf("over the count limit: %d batches", n)
	}
	if n := len(cwBatches([]cwEvent{{0, "a"}, {cwMaxBatchSpanMs, "b"}})); n != 2 {
		t.Fatalf("24 h span: %d batches", n)
	}
}

func TestCloudWatchEgressAndConfig(t *testing.T) {
	srv, calls := cwServer(t, func(string, int) (int, string) { return 200, "{}" })
	cfg := cwCfg(srv.URL)
	cfg.Egress = "public"
	_, err := cwSend(t, cfg, []LogLine{{Container: "c", Message: "m"}})
	var de *drainErr
	if !errors.As(err, &de) || de.class != errPolicy || len(calls()) != 0 {
		t.Fatalf("loopback must be refused under the public policy: %v", err)
	}
	cfg.Token = ""
	if _, err := newSender(cfg, "srv1"); err == nil {
		t.Fatal("a drain without the secret key must be invalid")
	}
}

func TestCloudWatchNeverFollowsARedirect(t *testing.T) {
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer srv.Close()
	if _, err := cwSend(t, cwCfg(srv.URL), []LogLine{{Container: "tugra_a", Message: "m"}}); err == nil {
		t.Fatal("a redirect must fail the delivery")
	}
	if n := elsewhere.Load(); n != 0 {
		t.Fatalf("the other host was called %d times", n)
	}
}
