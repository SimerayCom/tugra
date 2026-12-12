// Package endpoints keeps the agent's ordered list of hub endpoints.
//
// The agent starts with the single URL it was installed with (the bootstrap endpoint). The hub can later push a
// signed list (primary + fallbacks) so a change of the hub's public address (a panel domain set, changed or removed)
// never strands the agent. The list is persisted in the agent's state directory, so it survives restarts and a
// self-update. Everything here is pure data + file I/O: whether a list may be ACCEPTED (hub signature, anti-replay)
// is decided by the caller with the pinned hub key; this package only enforces the shape and the transport policy.
package endpoints

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// MaxEndpoints bounds a hub-pushed list (primary + a few fallbacks is all anyone needs).
const MaxEndpoints = 8

// PinPrefix is the only fingerprint scheme: sha256 of the hub certificate's DER, hex, e.g. "sha256:ab12...".
const PinPrefix = "sha256:"

// Endpoint is one hub address. URL is the WebSocket URL (wss://host/agent). Pin, when set, is the sha256 fingerprint of
// the leaf certificate the hub must present (a self-signed hub on a bare IP); without it the system roots decide.
type Endpoint struct {
	URL string `json:"url"`
	Pin string `json:"pin,omitempty"`
}

// State is what is persisted (~/.tugra/endpoints.json).
type State struct {
	// Bootstrap is the endpoint given at install (--hub / TUGRA_HUB). It is the last-resort fallback and the reset
	// point: re-running the installer with a different --hub starts over from it.
	Bootstrap Endpoint `json:"bootstrap"`
	// Insecure records the operator's explicit opt-in for plain ws:// (--hub-insecure), or a legacy plain-ws install
	// that was enrolled before this policy existed.
	Insecure bool `json:"insecure,omitempty"`
	// Rev is the revision of the last accepted hub list (anti-replay: a lower rev is refused).
	Rev int64 `json:"rev"`
	// List is the last accepted hub list, primary first. Empty until the hub pushes one.
	List []Endpoint `json:"list,omitempty"`
}

// Manager is the live, persisted endpoint list. Safe for concurrent use.
type Manager struct {
	mu   sync.Mutex
	path string
	st   State
	// applyMu serializes Apply (one hub list at a time); mu guards only the in-memory state and is never held across I/O.
	applyMu sync.Mutex
	// saving is set while the one persistence worker is committing a revision: a hung write cannot pin its caller (Apply
	// gives up after persistTimeout) and cannot pile up workers (the next Apply is refused while it is still stuck).
	// inflightRev (under mu) is the revision the worker is committing; pending is its outcome channel once Apply stopped
	// waiting for it (see Pending).
	saving         atomic.Bool
	inflightRev    int64
	pending        chan SaveResult
	persistTimeout time.Duration // 0: defaultPersistTimeout
	// writeFile writes the state file (nil: os.WriteFile). A seam for tests.
	writeFile func(name string, b []byte, perm os.FileMode) error
}

// defaultPersistTimeout bounds how long Apply waits for the state file to be written.
const defaultPersistTimeout = 5 * time.Second

// SaveResult is the final outcome of committing one hub list.
type SaveResult struct {
	Changed bool  // the effective dial order changed
	Err     error // nil: the list is on disk AND published
}

// ErrSavePending means the save did not finish within the persistence timeout: the outcome is NOT known yet (it is not a
// rejection). Pending() delivers it once the worker is done.
var ErrSavePending = errors.New("hub endpoint list is still being saved")

// ErrSaveBusy means an earlier save is still stuck; this list was not taken.
var ErrSaveBusy = errors.New("the previous save of the state file has not finished")

// ErrSaveFailed wraps any failure to persist a list; the published list is left as it was, so the hub's resend can be
// applied again and its change still triggers the switch.
var ErrSaveFailed = errors.New("hub endpoint list could not be saved")

// Open loads the persisted list and reconciles it with the bootstrap endpoint of this run. A path of "" keeps the
// state in memory only (tests). If the bootstrap differs from the persisted one the operator re-installed with a new
// address: the hub-pushed list is dropped and the list starts over from the new bootstrap.
func Open(path string, bootstrap Endpoint, insecure bool) (*Manager, error) {
	m := &Manager{path: path}
	var prev State
	if path != "" {
		if b, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(b, &prev)
		}
	}
	if prev.Bootstrap.URL == bootstrap.URL && prev.Bootstrap.Pin == bootstrap.Pin {
		m.st = prev
		m.st.Insecure = prev.Insecure || insecure
	} else {
		m.st = State{Bootstrap: bootstrap, Insecure: insecure}
	}
	if err := m.save(); err != nil {
		return m, err
	}
	return m, nil
}

// Order is the dial order: the primary first, then the fallbacks as the hub ranked them, then the bootstrap endpoint
// if the hub's list no longer names it. Duplicates (same URL) are dropped, first one wins.
func (m *Manager) Order() []Endpoint {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.orderNoLock()
}

// Primary is the endpoint always retried first.
func (m *Manager) Primary() Endpoint {
	if o := m.Order(); len(o) > 0 {
		return o[0]
	}
	return Endpoint{}
}

// Rev is the revision of the last accepted hub list (0 = none yet).
func (m *Manager) Rev() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.st.Rev
}

// AllowPlain reports whether plain ws:// is permitted to non-internal hosts: only after the operator opted in at
// install (--hub-insecure) or for an install that was already enrolled over plain ws:// before this policy existed.
// A hub can therefore never talk an agent that installed over TLS down to plaintext.
func (m *Manager) AllowPlain() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.st.Insecure
}

// Bootstrap returns the install-time endpoint.
func (m *Manager) Bootstrap() Endpoint {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.st.Bootstrap
}

// ErrStaleRev is returned for a list older than the last accepted one (a replayed message).
var ErrStaleRev = errors.New("hub endpoint list is older than the one already accepted")

// Apply validates and persists a hub list that the caller has ALREADY verified against the pinned hub key. It reports
// whether the effective order changed. A list with a lower rev than the accepted one — or than the one being committed right
// now — is refused (replay); an identical rev re-applies idempotently.
//
// One persistence worker OWNS the commit and the publication of a revision as a single step: it writes the file and then,
// only if that worked, publishes the list (Order, Primary, Rev). So what readers see is always what is on disk, even when the
// write finishes late. Apply waits for the worker up to persistTimeout:
//   - success: (changed, nil);
//   - a failed write: ErrSaveFailed, nothing changed — the hub's resend recomputes `changed` against the saved state;
//   - no answer in time: ErrSavePending — NOT a rejection; the worker keeps going and Pending() delivers its outcome;
//   - an earlier save still stuck: ErrSaveBusy.
//
// Readers are never blocked: the in-memory lock is not held during the write.
func (m *Manager) Apply(rev int64, list []Endpoint) (changed bool, err error) {
	clean, err := m.validate(list)
	if err != nil {
		return false, err
	}
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	m.mu.Lock()
	floor := m.st.Rev
	if m.saving.Load() && m.inflightRev > floor {
		floor = m.inflightRev
	}
	if rev < floor {
		m.mu.Unlock()
		return false, ErrStaleRev
	}
	next := m.st
	next.Rev = rev
	next.List = clean
	m.mu.Unlock()
	if m.path == "" { // memory only: nothing to commit
		m.mu.Lock()
		before := orderOf(m.st)
		m.st = next
		m.mu.Unlock()
		return !equal(before, orderOf(next)), nil
	}
	if !m.saving.CompareAndSwap(false, true) {
		return false, ErrSaveBusy
	}
	m.mu.Lock()
	m.inflightRev = rev
	m.mu.Unlock()
	done := make(chan SaveResult, 1)
	go func() {
		// The worker is "saving" until its write is committed AND published, and not a moment after the caller can know it: the flag is
		// cleared BEFORE the outcome is sent. Cleared after (a defer), an Apply that returned on the outcome could start the next one while
		// the flag was still set and be refused with ErrSaveBusy by a worker that had already finished. The deferred clear only covers a
		// panic on the way (it must not run after a normal release: by then a newer worker may own the flag).
		released := false
		defer func() {
			if !released {
				m.saving.Store(false)
			}
		}()
		err := m.writeState(next)
		res := SaveResult{Err: err}
		if err == nil {
			m.mu.Lock()
			before := orderOf(m.st)
			m.st = next
			m.mu.Unlock()
			res.Changed = !equal(before, orderOf(next))
		} else {
			res.Err = fmt.Errorf("%w: %v", ErrSaveFailed, err)
		}
		released = true
		m.saving.Store(false)
		done <- res
	}()
	wait := m.persistTimeout
	if wait <= 0 {
		wait = defaultPersistTimeout
	}
	select {
	case res := <-done:
		return res.Changed, res.Err
	case <-time.After(wait):
		m.mu.Lock()
		m.pending = done
		m.mu.Unlock()
		return false, fmt.Errorf("%w (waited %s)", ErrSavePending, wait)
	}
}

// Quiesce waits (up to timeout) for the persistence worker to finish whatever it is writing, and reports whether it did. A
// shutdown, or a test that is about to remove the state directory, calls it so no write lands after that point.
func (m *Manager) Quiesce(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for m.saving.Load() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(2 * time.Millisecond)
	}
	return true
}

// Pending returns the outcome channel of the save Apply stopped waiting for (nil when there is none). The result — committed
// and published, or failed — arrives exactly once.
func (m *Manager) Pending() <-chan SaveResult {
	m.mu.Lock()
	defer m.mu.Unlock()
	p := m.pending
	m.pending = nil
	return p
}

func orderOf(st State) []Endpoint {
	mm := Manager{st: st}
	return mm.orderNoLock()
}

func (m *Manager) orderNoLock() []Endpoint {
	var out []Endpoint
	seen := map[string]bool{}
	for _, e := range append(append([]Endpoint{}, m.st.List...), m.st.Bootstrap) {
		if e.URL == "" || seen[e.URL] {
			continue
		}
		seen[e.URL] = true
		out = append(out, e)
	}
	return out
}

func equal(a, b []Endpoint) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (m *Manager) validate(list []Endpoint) ([]Endpoint, error) {
	if len(list) == 0 {
		return nil, errors.New("empty endpoint list")
	}
	if len(list) > MaxEndpoints {
		return nil, fmt.Errorf("too many endpoints (%d)", len(list))
	}
	plainOK := m.AllowPlain()
	var out []Endpoint
	seen := map[string]bool{}
	for _, e := range list {
		e.URL = strings.TrimSpace(e.URL)
		if err := CheckURL(e, plainOK); err != nil {
			return nil, err
		}
		if seen[e.URL] {
			continue
		}
		seen[e.URL] = true
		out = append(out, e)
	}
	return out, nil
}

// save writes the current state synchronously (Open only: nothing else runs yet).
func (m *Manager) save() error {
	m.mu.Lock()
	st := m.st
	m.mu.Unlock()
	return m.writeState(st)
}

// writeState writes one snapshot atomically (temporary file, then rename).
func (m *Manager) writeState(st State) error {
	if m.path == "" {
		return nil
	}
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(m.path), 0o700); err != nil {
		return err
	}
	tmp := m.path + ".tmp"
	wf := m.writeFile
	if wf == nil {
		wf = os.WriteFile
	}
	if err := wf(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.path)
}

// IsPlain reports whether the URL is a plaintext ws:// (or http://) endpoint.
func IsPlain(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	s := strings.ToLower(u.Scheme)
	return s == "ws" || s == "http"
}

// IsLoopbackOrInternal reports a host that never leaves the machine / the docker network: loopback, localhost, or a
// single-label name (a compose service such as hub-api). Plain ws:// to these is the normal single-box setup.
func IsLoopbackOrInternal(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "localhost" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return !strings.Contains(h, ".") && h != ""
}

// CheckURL validates one endpoint's shape and transport policy.
//   - scheme wss (or ws when plainOK / loopback / internal); http(s) is refused (it is a WebSocket URL),
//   - a host is required, no userinfo,
//   - a pin must be "sha256:" + 64 hex chars and only makes sense for wss,
//   - wss to a bare IP needs a pin (no public CA issues certificates for IPs the hub could present).
func CheckURL(e Endpoint, plainOK bool) error {
	u, err := url.Parse(e.URL)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return fmt.Errorf("invalid hub endpoint %q", e.URL)
	}
	if u.User != nil {
		return fmt.Errorf("hub endpoint %q must not carry credentials", e.URL)
	}
	switch strings.ToLower(u.Scheme) {
	case "wss":
		if e.Pin == "" && net.ParseIP(u.Hostname()) != nil {
			return fmt.Errorf("hub endpoint %q is a bare IP over TLS and needs a certificate pin", e.URL)
		}
	case "ws":
		if e.Pin != "" {
			return fmt.Errorf("hub endpoint %q is plain ws:// and cannot be pinned", e.URL)
		}
		if !plainOK && !IsLoopbackOrInternal(u.Hostname()) {
			return fmt.Errorf("hub endpoint %q is plain ws:// and plaintext was not opted into at install (--hub-insecure)", e.URL)
		}
	default:
		return fmt.Errorf("hub endpoint %q: unsupported scheme %q", e.URL, u.Scheme)
	}
	if e.Pin != "" {
		if _, err := ParsePin(e.Pin); err != nil {
			return err
		}
	}
	return nil
}

// ParsePin decodes "sha256:<64 hex>" into the 32 raw bytes.
func ParsePin(pin string) ([]byte, error) {
	h := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(pin)), PinPrefix)
	if len(h) != 64 {
		return nil, fmt.Errorf("invalid certificate pin %q", pin)
	}
	b, err := hex.DecodeString(h)
	if err != nil {
		return nil, fmt.Errorf("invalid certificate pin %q", pin)
	}
	return b, nil
}

// NormalizePin lower-cases and prefixes a user-supplied fingerprint ("AB:CD:..." and bare hex both accepted).
func NormalizePin(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, PinPrefix)
	s = strings.ReplaceAll(s, ":", "")
	if _, err := ParsePin(s); err != nil {
		return "", err
	}
	return PinPrefix + s, nil
}

// Fingerprint is the pin of a DER certificate.
func Fingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	return PinPrefix + hex.EncodeToString(sum[:])
}

// ErrPinMismatch is returned when a pinned endpoint presents another certificate.
var ErrPinMismatch = errors.New("hub certificate does not match the pinned fingerprint")

// TLSConfig is the client TLS config for an endpoint: the system roots when there is no pin, otherwise the leaf
// certificate must hash to the pin (the standard chain check is replaced by the leaf pin, which is what a
// self-signed hub on a bare IP needs). onLeaf (may be nil) receives the verified leaf DER.
func TLSConfig(pin string, onLeaf func(der []byte)) (*tls.Config, error) {
	if pin == "" {
		return &tls.Config{MinVersion: tls.VersionTLS12}, nil
	}
	want, err := ParsePin(pin)
	if err != nil {
		return nil, err
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		// The default chain verification is replaced by the leaf pin below; nothing is accepted without it.
		InsecureSkipVerify: true, //nolint:gosec // pinned leaf, verified in VerifyPeerCertificate
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			if len(raw) == 0 {
				return ErrPinMismatch
			}
			got := sha256.Sum256(raw[0])
			if subtle.ConstantTimeCompare(got[:], want) != 1 {
				return ErrPinMismatch
			}
			if onLeaf != nil {
				onLeaf(raw[0])
			}
			return nil
		},
	}, nil
}

// HTTPClient is an *http.Client that dials the endpoint with its pin enforced (for the WebSocket dial and for the
// signed file-transfer relay on the same origin). No overall Timeout: a WebSocket and a transfer are long-lived.
func HTTPClient(pin string, onLeaf func(der []byte)) (*http.Client, error) {
	cfg, err := TLSConfig(pin, onLeaf)
	if err != nil {
		return nil, err
	}
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = cfg
	t.ResponseHeaderTimeout = 30 * time.Second
	return &http.Client{Transport: t, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, nil
}
