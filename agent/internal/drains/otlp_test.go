package drains

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

func TestRedactMasksCredentials(t *testing.T) {
	cases := map[string]string{
		`GET /api Authorization: Bearer abcdefghijklmnop123`:            `Authorization: <redacted>`,
		`headers={"authorization":"Basic dXNlcjpwYXNz"}`:                 `"authorization":"<redacted>`,
		`Cookie: sid=abc123; other=1`:                                    `Cookie: <redacted>`,
		`login failed password=hunter22 user=bob`:                        `password=<redacted> user=bob`,
		`{"token": "tok_9f8e7d6c5b4a", "ok": true}`:                      `"token": "<redacted>"`,
		`api_key=sk_live_123456789`:                                      `api_key=<redacted>`,
		`jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpM`: `jwt <redacted-jwt>`,
		`connecting to postgres://app:s3cretpw@db:5432/app`:             `postgres://app:<redacted>@db:5432/app`,
	}
	for in, want := range cases {
		if got := Redact(in, nil); !strings.Contains(got, want) {
			t.Errorf("Redact(%q) = %q, want it to contain %q", in, got, want)
		}
	}
	if got := Redact("user signed in", nil); got != "user signed in" {
		t.Errorf("an ordinary line changed: %q", got)
	}
}

func TestRedactMasksTheContainersOwnSecrets(t *testing.T) {
	vals := secretEnvValues([]string{"STRIPE_SECRET_KEY=sk_live_abcdefgh", "NODE_ENV=production", "SHORT_TOKEN=abc", "DATABASE_URL=postgres://u:p@h/d", "PORT=3000000000"})
	if len(vals) != 2 {
		t.Fatalf("picked %v", vals)
	}
	got := Redact("charging with sk_live_abcdefgh on production", vals)
	if strings.Contains(got, "sk_live_abcdefgh") || !strings.Contains(got, "production") {
		t.Errorf("got %q", got)
	}
}

func TestFormatOTLP(t *testing.T) {
	prev := containerSecrets
	containerSecrets = func(string) []string { return []string{"supersecretvalue"} }
	defer func() { containerSecrets = prev }()
	now := time.Unix(1_765_000_000, 0)
	ts := time.Unix(1_764_999_999, 5)
	body, headers, err := format(protocol.DrainCfg{Type: "otlp", AppID: "app1", Host: "venueplus-backend"}, "srv1", []LogLine{
		{Container: "tugra_app1", Message: "boot with supersecretvalue", TS: ts, Stream: "stderr"},
		{Container: "tugra_app1", Message: "ready"},
		{Container: "tugra_app1-worker-1", Message: "tick"},
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	if headers["content-type"] != "application/json" || headers["authorization"] != "" {
		t.Errorf("headers %v", headers)
	}
	var doc struct {
		ResourceLogs []struct {
			Resource struct {
				Attributes []otlpKV `json:"attributes"`
			} `json:"resource"`
			ScopeLogs []struct {
				LogRecords []otlpRecord `json:"logRecords"`
			} `json:"scopeLogs"`
		} `json:"resourceLogs"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.ResourceLogs) != 2 {
		t.Fatalf("want one resource per container, got %d", len(doc.ResourceLogs))
	}
	attrs := map[string]string{}
	for _, a := range doc.ResourceLogs[0].Resource.Attributes {
		attrs[a.Key] = a.Value["stringValue"]
	}
	want := map[string]string{"service.name": "app1", "tugra.app_id": "app1", "tugra.container": "tugra_app1", "host.name": "venueplus-backend", "tugra.server_id": "srv1"}
	for k, v := range want {
		if attrs[k] != v {
			t.Errorf("%s = %q, want %q", k, attrs[k], v)
		}
	}
	recs := doc.ResourceLogs[0].ScopeLogs[0].LogRecords
	if len(recs) != 2 || recs[0].Body["stringValue"] != "boot with <redacted>" || recs[0].TimeUnixNano != "1764999999000000005" || recs[0].Attributes[0].Value["stringValue"] != "stderr" {
		t.Errorf("records %+v", recs)
	}
	if recs[1].TimeUnixNano != "1765000000000000000" { // no docker timestamp: the send time
		t.Errorf("fallback time %s", recs[1].TimeUnixNano)
	}
	_, h2, _ := format(protocol.DrainCfg{Type: "otlp", Token: "t0k"}, "srv1", nil, now)
	if h2["authorization"] != "Bearer t0k" {
		t.Errorf("token header %v", h2)
	}
}
