package terminal

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// outputHas reports whether a complete output line (not echoed command text) equals want.
func outputHas(c *collector, want string) bool {
	for _, l := range strings.Split(strings.ReplaceAll(c.string(), "\r", ""), "\n") {
		if l == want {
			return true
		}
	}
	return false
}

// Input is non-blocking and ordered: with a foreground process that never reads stdin, the PTY fills, the queue fills,
// and Input then reports ErrInputQueueFull at once instead of blocking its caller; Close ends the blocked writer and
// the shell.
func TestInputNeverBlocksWhenTheShellStopsReading(t *testing.T) {
	out := &collector{}
	exited := make(chan struct{})
	var once sync.Once
	s, err := Start("", 80, 24, out.add, func(int) { once.Do(func() { close(exited) }) })
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Close()
	// The marker is computed by the shell (40+2), so it appears only as OUTPUT, never in the echoed command; it is
	// printed after raw mode is on and right before `sleep` replaces the shell: from then on nothing reads stdin.
	if err := s.Input([]byte("stty raw -echo; echo READY-$((40+2)); exec sleep 30\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return outputHas(out, "READY-42") })

	chunk := []byte(strings.Repeat("x", 256<<10))
	var full error
	start := time.Now()
	for i := 0; i < 200 && full == nil; i++ {
		t0 := time.Now()
		full = s.Input(chunk)
		if d := time.Since(t0); d > time.Second {
			t.Fatalf("Input blocked for %v on chunk %d", d, i)
		}
	}
	if !errors.Is(full, ErrInputQueueFull) {
		t.Fatalf("52 MB of unread input never reported a full queue (last error %v)", full)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("filling the queue took %v", time.Since(start))
	}

	s.Close() // kills the shell and closes the PTY, which also frees the writer blocked on it
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		t.Fatal("the session did not end after Close")
	}
	select {
	case <-s.inputDone:
	default:
		t.Fatal("the input worker was still running after the session ended")
	}
	if err := s.Input([]byte("x")); err == nil {
		t.Fatal("Input on a closed session must fail")
	}
}

// Queued input reaches the shell in order. Each command prints a record the shell computed (n*11), so a match is a real
// output line, never the echoed command text.
func TestInputIsDeliveredInOrder(t *testing.T) {
	out := &collector{}
	s, err := Start("", 80, 24, out.add, nil)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Close()
	for _, n := range []int{1, 2, 3} {
		if err := s.Input([]byte(fmt.Sprintf("echo REC-$((%d*11))\n", n))); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, func() bool { return outputHas(out, "REC-33") })
	var recs []string
	for _, l := range strings.Split(strings.ReplaceAll(out.string(), "\r", ""), "\n") {
		if strings.HasPrefix(l, "REC-") && !strings.Contains(l, "$") {
			recs = append(recs, l)
		}
	}
	if strings.Join(recs, ",") != "REC-11,REC-22,REC-33" {
		t.Fatalf("output records = %v, want REC-11, REC-22, REC-33 in order", recs)
	}
}

// A shell that ends by itself (the user types `exit`) must release everything the session holds: the input worker has
// returned and the PTY is closed by the time the exit callback fires, not only after an explicit Close.
func TestNaturalExitReleasesTheInputWorkerAndPty(t *testing.T) {
	type exit struct {
		code      int
		inputDone bool
		ptyClosed bool
	}
	got := make(chan exit, 1)
	var s *Session
	var mu sync.Mutex
	s, err := Start("", 80, 24, func([]byte) {}, func(code int) {
		mu.Lock()
		defer mu.Unlock()
		var e exit
		e.code = code
		select {
		case <-s.inputDone:
			e.inputDone = true
		default:
		}
		_, werr := s.ptmx.Write([]byte("x"))
		e.ptyClosed = errors.Is(werr, os.ErrClosed)
		got <- e
	})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock() // s is assigned before the callback may read it
	mu.Unlock()
	if err := s.Input([]byte("exit 3\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case e := <-got:
		if e.code != 3 {
			t.Fatalf("exit code = %d, want the shell's own 3", e.code)
		}
		if !e.inputDone || !e.ptyClosed {
			t.Fatalf("at exit callback: input worker returned=%v, pty closed=%v (both must be true)", e.inputDone, e.ptyClosed)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the shell never exited")
	}
}
