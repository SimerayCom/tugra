package drains

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// PutLogEvents limits, from the CloudWatch Logs API reference.
const (
	cwMaxBatchBytes   = 1048576 // UTF-8 message bytes plus cwEventOverhead per event
	cwEventOverhead   = 26
	cwMaxBatchEvents  = 10000
	cwMaxBatchSpanMs  = 24 * 60 * 60 * 1000
	cwMaxStreamName   = 512
	cwMaxResponseBody = 64 * 1024
)

type cwEvent struct {
	Timestamp int64  `json:"timestamp"`
	Message   string `json:"message"`
}

// cloudWatchSender ships lines to one CloudWatch Logs group, one stream per server and container. The secret access key
// (cfg.Token) is only ever used to sign. The log group must exist; a missing stream is created.
type cloudWatchSender struct {
	client *http.Client
	tr     *http.Transport
	cfg    protocol.DrainCfg
	host   string
	now    func() time.Time

	mu   sync.Mutex
	lost int64
}

func newCloudWatchSender(cfg protocol.DrainCfg, serverID string) (Sender, error) {
	u, err := url.Parse(cfg.Endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("bad cloudwatch endpoint")
	}
	o := cfg.Options
	if o == nil || o.Region == "" || o.LogGroup == "" || o.AccessKeyID == "" || cfg.Token == "" {
		return nil, fmt.Errorf("incomplete cloudwatch config")
	}
	egress := cfg.Egress
	if egress == "" {
		egress = egressPublic // fail closed, as the other transports do
	}
	host := cfg.Host
	if host == "" {
		host = serverID
	}
	tr := guardedTransport(egress)
	client := &http.Client{
		Timeout:   10 * time.Second,
		Transport: tr,
		// the signature is bound to the host: a redirect is an error, never followed
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return &cloudWatchSender{client: client, tr: tr, cfg: cfg, host: host, now: time.Now}, nil
}

func (s *cloudWatchSender) Close() { s.tr.CloseIdleConnections() }

func (s *cloudWatchSender) takeLoss() (int64, int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.lost
	s.lost = 0
	return n, 0
}

// cwStreamName is "<server>/<container>" without the two characters a stream name may not hold.
func cwStreamName(host, container string) string {
	name := strings.Map(func(r rune) rune {
		if r == ':' || r == '*' || r == utf8.RuneError || unicode.IsControl(r) {
			return '-'
		}
		return r
	}, host+"/"+container)
	return cutUTF8(name, cwMaxStreamName)
}

// cutUTF8 cuts s to at most max bytes without splitting a rune.
func cutUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	for max > 0 && !utf8.RuneStart(s[max]) {
		max--
	}
	return s[:max]
}

// cwMessage makes a line acceptable as an event: valid UTF-8 (so the counted bytes are the sent ones), never empty,
// never above the single-event limit.
func cwMessage(s string) string {
	s = cutUTF8(strings.ToValidUTF8(s, "\uFFFD"), cwMaxBatchBytes-cwEventOverhead)
	if s == "" {
		return " "
	}
	return s
}

// cwBatches splits chronologically ordered events by the request limits (bytes, count, time span).
func cwBatches(events []cwEvent) [][]cwEvent {
	var out [][]cwEvent
	start, size := 0, 0
	for i, e := range events {
		n := len(e.Message) + cwEventOverhead
		if i > start && (size+n > cwMaxBatchBytes || i-start >= cwMaxBatchEvents || e.Timestamp-events[start].Timestamp >= cwMaxBatchSpanMs) {
			out = append(out, events[start:i])
			start, size = i, 0
		}
		size += n
	}
	if start < len(events) {
		out = append(out, events[start:])
	}
	return out
}

func (s *cloudWatchSender) Send(ctx context.Context, lines []LogLine) error {
	ctx, cancel := context.WithTimeout(ctx, batchSendBudget)
	defer cancel()
	now := s.now()
	var streams []string
	byStream := map[string][]cwEvent{}
	for _, l := range lines {
		name := cwStreamName(s.host, l.Container)
		if _, ok := byStream[name]; !ok {
			streams = append(streams, name)
		}
		ts := l.TS
		if ts.IsZero() {
			ts = now
		}
		byStream[name] = append(byStream[name], cwEvent{Timestamp: ts.UnixMilli(), Message: cwMessage(l.Message)})
	}
	var lost int64
	for _, name := range streams {
		events := byStream[name]
		sort.SliceStable(events, func(i, j int) bool { return events[i].Timestamp < events[j].Timestamp })
		for _, batch := range cwBatches(events) {
			n, err := s.put(ctx, name, batch)
			if err != nil {
				return err
			}
			lost += n
		}
	}
	s.mu.Lock()
	s.lost += lost
	s.mu.Unlock()
	return nil
}

// put sends one batch and returns how many events the service rejected (too old, expired or too new).
func (s *cloudWatchSender) put(ctx context.Context, stream string, events []cwEvent) (int64, error) {
	payload := map[string]any{"logGroupName": s.cfg.Options.LogGroup, "logStreamName": stream, "logEvents": events}
	body, kind, err := s.call(ctx, "PutLogEvents", payload)
	if kind == "ResourceNotFoundException" { // the stream (or the group) is missing: create the stream, once
		create := map[string]any{"logGroupName": s.cfg.Options.LogGroup, "logStreamName": stream}
		_, ck, cerr := s.call(ctx, "CreateLogStream", create)
		if cerr != nil && ck != "ResourceAlreadyExistsException" {
			return 0, cerr
		}
		body, _, err = s.call(ctx, "PutLogEvents", payload)
	}
	if err != nil {
		return 0, err
	}
	var res struct {
		Rejected *struct {
			ExpiredEnd  *int `json:"expiredLogEventEndIndex"`
			TooNewStart *int `json:"tooNewLogEventStartIndex"`
			TooOldEnd   *int `json:"tooOldLogEventEndIndex"`
		} `json:"rejectedLogEventsInfo"`
	}
	if json.Unmarshal(body, &res) != nil || res.Rejected == nil {
		return 0, nil
	}
	old, n := 0, 0
	for _, end := range []*int{res.Rejected.ExpiredEnd, res.Rejected.TooOldEnd} { // exclusive end indexes
		if end != nil && *end > old {
			old = *end
		}
	}
	n = old
	if start := res.Rejected.TooNewStart; start != nil && *start >= 0 && *start < len(events) {
		n += len(events) - *start
	}
	return int64(min(n, len(events))), nil
}

// call runs one signed API request with the bounded retries of the other sinks. kind is the service's error name.
func (s *cloudWatchSender) call(ctx context.Context, action string, payload any) (body []byte, kind string, err error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, "", err
	}
	var last error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, kind, last
			case <-time.After(time.Duration(attempt) * 300 * time.Millisecond):
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.Endpoint, bytes.NewReader(raw))
		if err != nil {
			return nil, "", newDrainErr(errConfig, true, err)
		}
		req.Header.Set("Content-Type", "application/x-amz-json-1.1")
		req.Header.Set("X-Amz-Target", "Logs_20140328."+action)
		signV4(req, raw, s.cfg.Options.AccessKeyID, s.cfg.Token, s.cfg.Options.Region, "logs", s.now())
		resp, err := s.client.Do(req)
		if err != nil {
			de := classifyErr(err)
			if de.permanent || ctx.Err() != nil {
				return nil, "", de
			}
			last, kind = de, ""
			continue
		}
		body, _ = io.ReadAll(io.LimitReader(resp.Body, cwMaxResponseBody))
		_ = resp.Body.Close()
		code := resp.StatusCode
		if code >= 200 && code < 300 {
			return body, "", nil
		}
		kind = cwErrorKind(resp.Header, body)
		status := &httpStatusErr{endpoint: s.cfg.Endpoint, code: code}
		switch {
		case kind == "ThrottlingException" || kind == "ServiceUnavailableException" || retriable(code):
			last = newDrainErr(errHTTP, false, status)
		case kind == "ResourceNotFoundException":
			return nil, kind, newDrainErr(errConfig, true, status)
		case code == 401 || code == 403 || kind == "UnrecognizedClientException" || kind == "InvalidSignatureException" || kind == "AccessDeniedException":
			return nil, kind, newDrainErr(errAuth, true, status)
		default:
			return nil, kind, newDrainErr(errHTTP, true, status)
		}
	}
	return nil, kind, last
}

// cwErrorKind reads the error name of a JSON-protocol answer ("prefix#Name" in __type, or the error-type header).
func cwErrorKind(h http.Header, body []byte) string {
	var e struct {
		Type string `json:"__type"`
	}
	_ = json.Unmarshal(body, &e)
	if e.Type == "" {
		e.Type, _, _ = strings.Cut(h.Get("X-Amzn-ErrorType"), ":")
	}
	if i := strings.LastIndexByte(e.Type, '#'); i >= 0 {
		return e.Type[i+1:]
	}
	return e.Type
}
