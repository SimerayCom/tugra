package terminal

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// Input is non-blocking and ordered: with a foreground process that never reads stdin, the PTY fills, the queue fills,
// and Input then reports ErrInputQueueFull at once instead of blocking its caller; Close ends the blocked writer and
// the shell.
func TestInputNeverBlocksWhenTheShellStopsReading(t *testing.T) {
	var mu sync.Mutex
	exited := make(chan struct{})
	var once sync.Once
	s, err := Start("", 80, 24, func([]byte) {}, func(int) { mu.Lock(); once.Do(func() { close(exited) }); mu.Unlock() })
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Close()
	if err := s.Input([]byte("stty raw -echo; exec sleep 30\n")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond) // the shell takes the line; `sleep` then never reads the terminal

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
	if err := s.Input([]byte("x")); err == nil {
		t.Fatal("Input on a closed session must fail")
	}
}

// Queued input still reaches the shell in order.
func TestInputIsDeliveredInOrder(t *testing.T) {
	out := &collector{}
	s, err := Start("", 80, 24, out.add, nil)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Close()
	for _, line := range []string{"echo first-aa\n", "echo second-bb\n", "echo third-cc\n"} {
		if err := s.Input([]byte(line)); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, func() bool { return strings.Contains(out.string(), "third-cc") })
	o := out.string()
	// the echoed command lines come first; look at the outputs (a line that is not the typed command)
	i1, i2, i3 := strings.LastIndex(o, "first-aa"), strings.LastIndex(o, "second-bb"), strings.LastIndex(o, "third-cc")
	if !(i1 < i2 && i2 < i3) {
		t.Fatalf("out of order: %q", o)
	}
}
