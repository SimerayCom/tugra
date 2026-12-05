package drains

import (
	"encoding/json"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// OTLP/HTTP JSON (an OpenTelemetry collector's /v1/logs): one resource per container, carrying the app id, the container and
// the host, so the logs of one app or one container can be found again. Every message is masked before it leaves the server.

type otlpKV struct {
	Key   string            `json:"key"`
	Value map[string]string `json:"value"`
}

func otlpStr(k, v string) otlpKV { return otlpKV{Key: k, Value: map[string]string{"stringValue": v}} }

type otlpRecord struct {
	TimeUnixNano         string            `json:"timeUnixNano"`
	ObservedTimeUnixNano string            `json:"observedTimeUnixNano"`
	Body                 map[string]string `json:"body"`
	Attributes           []otlpKV          `json:"attributes"`
}

func formatOTLP(d protocol.DrainCfg, serverID string, lines []LogLine, now time.Time) ([]byte, error) {
	type scopeLogs struct {
		Scope      map[string]string `json:"scope"`
		LogRecords []otlpRecord      `json:"logRecords"`
	}
	type resourceLogs struct {
		Resource  map[string][]otlpKV `json:"resource"`
		ScopeLogs []scopeLogs         `json:"scopeLogs"`
	}
	host := d.Host
	if host == "" {
		host = serverID
	}
	idx := map[string]int{}
	var out []resourceLogs
	observed := strconv.FormatInt(now.UnixNano(), 10)
	for _, l := range lines {
		i, ok := idx[l.Container]
		if !ok {
			i = len(out)
			idx[l.Container] = i
			service := d.AppID
			if service == "" {
				service = l.Container
			}
			attrs := []otlpKV{otlpStr("service.name", service), otlpStr("host.name", host), otlpStr("tugra.server_id", serverID), otlpStr("tugra.container", l.Container)}
			if d.AppID != "" {
				attrs = append(attrs, otlpStr("tugra.app_id", d.AppID))
			}
			out = append(out, resourceLogs{Resource: map[string][]otlpKV{"attributes": attrs}, ScopeLogs: []scopeLogs{{Scope: map[string]string{"name": "tugra"}}}})
		}
		ts := l.TS
		if ts.IsZero() {
			ts = now
		}
		stream := l.Stream
		if stream == "" {
			stream = "stdout"
		}
		rec := otlpRecord{
			TimeUnixNano:         strconv.FormatInt(ts.UnixNano(), 10),
			ObservedTimeUnixNano: observed,
			Body:                 map[string]string{"stringValue": Redact(l.Message, containerSecrets(l.Container))},
			Attributes:           []otlpKV{otlpStr("log.iostream", stream)},
		}
		out[i].ScopeLogs[0].LogRecords = append(out[i].ScopeLogs[0].LogRecords, rec)
	}
	return json.Marshal(map[string]any{"resourceLogs": out})
}

// ---- masking ----

var redactPatterns = []struct {
	re   *regexp.Regexp
	with string
}{
	// Authorization: Bearer x / authorization=x
	{regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token|digest)\s+)?[^\s"',;]+`), `${1}<redacted>`},
	{regexp.MustCompile(`(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}`), `${1}<redacted>`},
	// Cookie / Set-Cookie header values
	{regexp.MustCompile(`(?i)((?:set-)?cookie["']?\s*[:=]\s*["']?)[^\r\n"']+`), `${1}<redacted>`},
	// password=…, "token": "…", api_key=…
	{regexp.MustCompile(`(?i)(["']?\b(?:password|passwd|pwd|pass|secret|client_secret|token|access_token|refresh_token|id_token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|session[_-]?id|sessionid)["']?\s*[:=]\s*["']?)[^\s"',;&}]+`), `${1}<redacted>`},
	// a JWT anywhere
	{regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), `<redacted-jwt>`},
	// user:password@ in a URL
	{regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://[^\s:/@]+:)[^\s@/]+@`), `${1}<redacted>@`},
}

// Redact masks credentials in one log line: the container's own secret env values first (exact), then the usual shapes.
func Redact(msg string, secrets []string) string {
	for _, s := range secrets {
		if s != "" && strings.Contains(msg, s) {
			msg = strings.ReplaceAll(msg, s, "<redacted>")
		}
	}
	for _, p := range redactPatterns {
		msg = p.re.ReplaceAllString(msg, p.with)
	}
	return msg
}

// secretEnvKey: env names whose values are treated as secrets.
var secretEnvKey = regexp.MustCompile(`(?i)(pass|secret|token|key|auth|credential|dsn|_url$|^url$|cookie|session|salt|signature|private|cert)`)

// secretEnvValues picks the values worth masking from `KEY=value` lines: secret-looking keys, values long enough not to
// mask ordinary words (8+), longest first so a value that contains another is masked whole.
func secretEnvValues(env []string) []string {
	var out []string
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || len(v) < 8 || !secretEnvKey.MatchString(k) {
			continue
		}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return len(out[i]) > len(out[j]) })
	return out
}

const secretsTTL = 10 * time.Minute

var secretsCache = struct {
	sync.Mutex
	m map[string]secretsEntry
}{m: map[string]secretsEntry{}}

type secretsEntry struct {
	vals []string
	at   time.Time
}

// containerSecrets returns the secret env values of a container (read with docker inspect, kept 10 minutes). Replaced in tests.
var containerSecrets = func(name string) []string {
	secretsCache.Lock()
	e, ok := secretsCache.m[name]
	secretsCache.Unlock()
	if ok && time.Since(e.at) < secretsTTL {
		return e.vals
	}
	var vals []string
	if b, err := exec.Command("docker", "inspect", "--format", "{{json .Config.Env}}", name).Output(); err == nil {
		var env []string
		if json.Unmarshal(b, &env) == nil {
			vals = secretEnvValues(env)
		}
	}
	secretsCache.Lock()
	if len(secretsCache.m) > 512 {
		secretsCache.m = map[string]secretsEntry{}
	}
	secretsCache.m[name] = secretsEntry{vals: vals, at: time.Now()}
	secretsCache.Unlock()
	return vals
}
