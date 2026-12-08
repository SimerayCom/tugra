package terminal

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

var csiRe = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)

// outputLines is what the terminal would show, line by line: escape sequences (a bash with bracketed paste, as on Debian,
// writes ESC[?2004l before a command's output) are removed and a carriage return rewinds to the start of the line. A
// line therefore equals a command's real output, never the echoed command text.
func outputLines(c *collector) []string {
	var lines []string
	for _, l := range strings.Split(csiRe.ReplaceAllString(c.string(), ""), "\n") {
		if i := strings.LastIndex(strings.TrimRight(l, "\r"), "\r"); i >= 0 {
			l = l[i+1:]
		}
		lines = append(lines, strings.TrimRight(l, "\r"))
	}
	return lines
}

// outputHas reports whether a complete output line equals want.
func outputHas(c *collector, want string) bool {
	for _, l := range outputLines(c) {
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
	for _, l := range outputLines(out) {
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

// A descendant that outlives the shell, ignores the hangup and keeps the slave PTY open leaves both the input write and the
// output read blocked on the master after the shell is killed. Closing the session must still release every goroutine of
// it: master I/O is cancellable, and the session's processes are cleaned up.
func TestCloseReleasesPtyIoHeldOpenByADescendant(t *testing.T) {
	out := &collector{}
	exited := make(chan struct{})
	var once sync.Once
	s, err := Start("", 80, 24, out.add, func(int) { once.Do(func() { close(exited) }) })
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Close()
	// A background sleep that ignores SIGHUP keeps the slave open; the shell itself is replaced by a sleep that never reads.
	if err := s.Input([]byte("stty raw -echo; trap '' HUP; sleep 60 & echo READY-$((40+2)); exec sleep 60\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return outputHas(out, "READY-42") })
	chunk := []byte(strings.Repeat("x", 256<<10))
	for i := 0; i < 64 && s.Input(chunk) == nil; i++ { // keep the input worker blocked in a PTY write
	}
	time.Sleep(200 * time.Millisecond)

	s.Close()
	for name, ch := range map[string]chan struct{}{"input worker": s.inputDone, "output reader": s.outputDone, "exit callback": exited} {
		select {
		case <-ch:
		case <-time.After(3 * time.Second):
			t.Fatalf("the %s is still running 3 s after Close: a goroutine is left blocked on the PTY", name)
		}
	}
}

// Close takes down what the shell started in its process group, not just the shell: a background job of a shell without job
// control (it shares the shell's group) must be gone after Close.
func TestCloseKillsTheShellsProcessGroup(t *testing.T) {
	out := &collector{}
	s, err := Start("", 80, 24, out.add, nil)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Close()
	// History expansion (which eats `$!`) and job control are switched off first, on their own line: both act when a line is read.
	if err := s.Input([]byte("set +H +m; trap '' HUP\n")); err != nil {
		t.Fatal(err)
	}
	if err := s.Input([]byte("sleep 61 & echo BGPID-$!-$((40+2))\n")); err != nil {
		t.Fatal(err)
	}
	var pid int
	waitFor(t, func() bool {
		for _, l := range outputLines(out) {
			if n, _ := fmt.Sscanf(l, "BGPID-%d-42", &pid); n == 1 && strings.HasSuffix(l, "-42") {
				return true
			}
		}
		return false
	})
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the background job %d is not running before Close: %v", pid, err)
	}
	s.Close()
	waitFor(t, func() bool { return processGone(pid) })
}

// processGone reports whether pid no longer runs. A zombie counts as gone: where nothing reaps orphans (PID 1 of a bare
// container), the killed job stays a zombie, which is dead for every purpose that matters here.
func processGone(pid int) bool {
	if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
		return true
	}
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	s := string(b)
	i := strings.LastIndex(s, ")")
	return i >= 0 && len(s) > i+2 && s[i+2] == 'Z'
}

// The process group is signalled only while its leader is unreaped: after Wait the numeric ID is free for an unrelated group.
// Sessions that end by themselves and sessions closed concurrently must never see a group signal after Wait returned.
func TestGroupSignalNeverFollowsTheLeadersReaping(t *testing.T) {
	var late, signals atomic.Int32
	old := killGroup
	killGroup = func(s *Session, pgid int) {
		signals.Add(1)
		if s.waited.Load() {
			late.Add(1)
		}
		old(s, pgid)
	}
	t.Cleanup(func() { killGroup = old })

	const n = 24
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		exited := make(chan struct{})
		var once sync.Once
		s, err := Start("", 80, 24, func([]byte) {}, func(int) { once.Do(func() { close(exited) }) })
		if err != nil {
			t.Fatal(err)
		}
		if sid, err := getsid(s.cmd.Process.Pid); err != nil || sid != s.cmd.Process.Pid {
			t.Fatalf("the shell is not its own session leader (sid=%d err=%v)", sid, err)
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			switch i % 3 {
			case 0: // the shell ends by itself
				_ = s.Input([]byte("exit\n"))
			case 1: // closed from outside while running
				s.Close()
			default: // both at once
				_ = s.Input([]byte("exit\n"))
				s.Close()
			}
			select {
			case <-exited:
			case <-time.After(5 * time.Second):
				t.Errorf("session %d never reported its exit", i)
			}
			s.Close() // closing again after the exit must stay harmless and signal nothing
		}(i)
	}
	wg.Wait()
	if late.Load() != 0 {
		t.Fatalf("%d of %d group signals were sent after the leader had been reaped (PID reuse hazard)", late.Load(), signals.Load())
	}
	if signals.Load() == 0 {
		t.Fatal("no group signal was observed at all: the test proves nothing")
	}
}

// getsid is syscall-level getsid(2) (the syscall package has no wrapper on Linux).
func getsid(pid int) (int, error) {
	r, _, errno := syscall.Syscall(syscall.SYS_GETSID, uintptr(pid), 0, 0)
	if errno != 0 {
		return -1, errno
	}
	return int(r), nil
}
