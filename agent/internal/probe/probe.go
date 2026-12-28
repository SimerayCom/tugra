package probe

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Op is the name of the operation, Capability the only one it runs under (granted per server by its owner, never by default).
const (
	Op         = "net.probe"
	Capability = "probe"
)

// What an answer can say. "ok" for HTTP means that the other side answered; whether its status is a good one is for the hub to say.
const (
	codeOK        = "ok"
	codeTimeout   = "timeout"
	codeRefused   = "refused"
	codeDNS       = "dns"
	codeTLS       = "tls"
	codeRedirects = "redirects"
	codeFailed    = "failed"
	// not looked at: these say nothing about the target
	codeBlocked = "blocked"
	codeOwn     = "own_address"
	codeBusy    = "busy"
)

const (
	minTimeoutMs = 1000
	maxTimeoutMs = 60000
	maxTargetLen = 2048
	maxHeader    = 64 << 10
	noRouteBody  = "404 page not found" // what a proxy answers when no app has the address
)

// Answer is all the hub gets to know.
type Answer struct {
	Code    string `json:"code"`
	Ms      int64  `json:"ms"`
	Status  int    `json:"status,omitempty"`
	NoRoute bool   `json:"noRoute,omitempty"`
}

type request struct {
	kind      string // http | tcp
	target    string
	method    string
	timeout   time.Duration
	redirects int
	insecure  bool
	own       []netip.Addr
}

var argNames = []string{"kind", "target", "method", "timeoutMs", "redirects", "insecure", "own"}

func parse(argsJSON string) (request, error) {
	var r request
	var args map[string]string
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return r, errors.New("arguments are not a JSON object of strings")
	}
	if len(args) != len(argNames) {
		return r, errors.New("wrong number of arguments")
	}
	for _, k := range argNames {
		if _, ok := args[k]; !ok {
			return r, fmt.Errorf("missing argument %q", k)
		}
	}
	number := func(key string, lo, hi int) (int, error) {
		n, err := strconv.Atoi(args[key])
		if err != nil || n < lo || n > hi || strconv.Itoa(n) != args[key] {
			return 0, fmt.Errorf("argument %q must be a whole number from %d to %d", key, lo, hi)
		}
		return n, nil
	}
	ms, err := number("timeoutMs", minTimeoutMs, maxTimeoutMs)
	if err != nil {
		return r, err
	}
	if r.redirects, err = number("redirects", 0, 20); err != nil {
		return r, err
	}
	r.timeout = time.Duration(ms) * time.Millisecond
	switch args["insecure"] {
	case "true":
		r.insecure = true
	case "false":
	default:
		return r, errors.New(`argument "insecure" must be "true" or "false"`)
	}
	if args["own"] != "" {
		for _, s := range strings.Split(args["own"], ",") {
			a, err := netip.ParseAddr(s)
			if err != nil {
				return r, errors.New(`argument "own" must be a list of addresses`)
			}
			r.own = append(r.own, a)
		}
	}
	r.kind, r.target, r.method = args["kind"], args["target"], args["method"]
	if r.target == "" || len(r.target) > maxTargetLen {
		return r, errors.New(`argument "target" is empty or too long`)
	}
	switch r.kind {
	case "http":
		if r.method != http.MethodGet && r.method != http.MethodHead {
			return r, errors.New(`argument "method" must be GET or HEAD`)
		}
		u, err := url.Parse(r.target)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
			return r, errors.New(`argument "target" must be an http or https address without a login`)
		}
	case "tcp":
		if r.method != "" {
			return r, errors.New(`argument "method" is for http`)
		}
		host, port, err := net.SplitHostPort(r.target)
		if err != nil || host == "" {
			return r, errors.New(`argument "target" must be host:port`)
		}
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return r, errors.New(`argument "target" has no valid port`)
		}
	default:
		return r, errors.New(`argument "kind" must be http or tcp`)
	}
	return r, nil
}

// prober holds what a test replaces: how names are resolved and which addresses may be connected to.
type prober struct {
	resolve func(ctx context.Context, host string) ([]netip.Addr, error)
	allow   func(addrs, own []netip.Addr) error
}

var live = prober{
	resolve: func(ctx context.Context, host string) ([]netip.Addr, error) {
		return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	},
	allow: allowed,
}

// Run does one probe. The error is for arguments outside the rule: nothing was sent then.
func Run(ctx context.Context, argsJSON string) (string, error) {
	r, err := parse(argsJSON)
	if err != nil {
		return "", err
	}
	if !limit.enter(time.Now()) {
		return encode(Answer{Code: codeBusy}), nil
	}
	defer limit.leave()
	return encode(live.probe(ctx, r)), nil
}

func encode(a Answer) string {
	b, _ := json.Marshal(a)
	return string(b)
}

func (p prober) probe(ctx context.Context, r request) Answer {
	ctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	start := time.Now()
	var a Answer
	if r.kind == "tcp" {
		conn, err := p.dial(ctx, r.target, r.own)
		if err == nil {
			_ = conn.Close()
		}
		a = Answer{Code: codeOf(ctx, err)}
	} else {
		a = p.http(ctx, r)
	}
	a.Ms = time.Since(start).Milliseconds()
	return a
}

// dial resolves the name itself and connects to an address it has checked, so a name cannot lead elsewhere between the two.
func (p prober) dial(ctx context.Context, address string, own []netip.Addr) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	var addrs []netip.Addr
	if a, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{a}
	} else if addrs, err = p.resolve(ctx, host); err != nil {
		return nil, &net.DNSError{Err: "lookup failed", Name: host, IsNotFound: true}
	}
	if len(addrs) == 0 {
		return nil, &net.DNSError{Err: "no addresses", Name: host, IsNotFound: true}
	}
	if err := p.allow(addrs, own); err != nil {
		return nil, err
	}
	var last error
	for i, a := range addrs {
		if i == 4 { // enough of them to say that it cannot be reached
			break
		}
		// an address that does not answer must leave time for the next one
		d := net.Dialer{Timeout: share(ctx, len(addrs)-i)}
		conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(a.Unmap().String(), port))
		if err == nil {
			return conn, nil
		}
		last = err
	}
	return nil, last
}

// share is the part of the time left for one of n attempts.
func share(ctx context.Context, n int) time.Duration {
	end, ok := ctx.Deadline()
	if !ok || n <= 1 {
		return 0
	}
	if d := time.Until(end) / time.Duration(min(n, 4)); d > 0 {
		return d
	}
	return time.Millisecond
}

var errRedirects = errors.New("too many redirects")

func (p prober) http(ctx context.Context, r request) Answer {
	transport := &http.Transport{
		// no Proxy: a proxy from the environment would connect where this agent must not
		DialContext:            func(ctx context.Context, _, address string) (net.Conn, error) { return p.dial(ctx, address, r.own) },
		TLSClientConfig:        &tls.Config{InsecureSkipVerify: r.insecure}, //nolint:gosec // the monitor's own setting, and nothing of the answer is used
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: maxHeader,
	}
	defer transport.CloseIdleConnections()
	client := http.Client{
		Transport: transport,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if r.redirects == 0 {
				return http.ErrUseLastResponse
			}
			if len(via) > r.redirects {
				return errRedirects
			}
			next.Header.Del("Referer")
			return nil
		},
	}
	req, err := http.NewRequestWithContext(ctx, r.method, r.target, nil)
	if err != nil {
		return Answer{Code: codeFailed}
	}
	req.Header.Set("User-Agent", "TugraUptime/1.0")
	res, err := client.Do(req)
	if err != nil {
		return Answer{Code: codeOf(ctx, err)}
	}
	defer res.Body.Close()
	a := Answer{Code: codeOK, Status: res.StatusCode}
	if res.StatusCode == http.StatusNotFound {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 64))
		a.NoRoute = strings.TrimSpace(string(b)) == noRouteBody
	}
	return a
}

func codeOf(ctx context.Context, err error) string {
	if err == nil {
		return codeOK
	}
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var record tls.RecordHeaderError
	var alert tls.AlertError
	var timeout net.Error
	switch {
	case errors.Is(err, errBlocked):
		return codeBlocked
	case errors.Is(err, errOwn):
		return codeOwn
	case errors.Is(err, errRedirects):
		return codeRedirects
	case ctx.Err() != nil:
		return codeTimeout
	case errors.As(err, &dns):
		return codeDNS
	case errors.As(err, &cert), errors.As(err, &record), errors.As(err, &alert):
		return codeTLS
	case errors.As(err, &timeout) && timeout.Timeout():
		return codeTimeout
	case isRefused(err):
		return codeRefused
	}
	return codeFailed
}
