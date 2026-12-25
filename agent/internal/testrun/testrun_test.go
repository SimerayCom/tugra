package testrun

import (
	"context"
	"errors"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

func fake(ps string, psErr error, calls *[]string) docker {
	var mu sync.Mutex
	return func(_ context.Context, args ...string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		*calls = append(*calls, strings.Join(args, " "))
		if args[0] == "ps" {
			return ps, psErr
		}
		return "", nil
	}
}

func acted(calls []string) string {
	var out []string
	for _, c := range calls {
		if !strings.HasPrefix(c, "ps ") {
			out = append(out, c)
		}
	}
	return strings.Join(out, ",")
}

func TestSweepStopsWhatIsLateAndRemovesOnlyWhatWasAbandoned(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	for name, c := range map[string]struct {
		ps, want string
		left     bool
	}{
		"nothing":                     {"", "", false},
		"in time":                     {"tugra-test-a-1\trunning\t1000060\n", "", true},
		"past its deadline":           {"tugra-test-a-1\trunning\t999999\n", "kill tugra-test-a-1", true},
		"ended, waiting for the hub":  {"tugra-test-a-1\texited\t999999\n", "", true},
		"ended and never collected":   {"tugra-test-a-1\texited\t900000\n", "rm -f -v tugra-test-a-1", false},
		"no deadline on it":           {"tugra-test-a-1\trunning\t\n", "kill tugra-test-a-1", true},
		"not one of ours, same label": {"web\trunning\t1\n", "", false},
	} {
		var calls []string
		if left := sweep(context.Background(), fake(c.ps, nil, &calls), now); left != c.left || acted(calls) != c.want {
			t.Errorf("%s: left=%v did %q, want left=%v %q", name, left, acted(calls), c.left, c.want)
		}
	}
	var calls []string
	if !sweep(context.Background(), fake("", errors.New("down"), &calls), now) {
		t.Error("when Docker does not answer it must look again")
	}
}

func TestSuperviseIsQuietUntilATestStarts(t *testing.T) {
	select {
	case <-wake:
	default:
	}
	ctx, cancel := context.WithCancel(context.Background())
	var mu sync.Mutex
	n := 0
	count := func() int { mu.Lock(); defer mu.Unlock(); return n }
	done := make(chan struct{})
	go func() {
		defer close(done)
		supervise(ctx, func(context.Context, ...string) (string, error) { mu.Lock(); n++; mu.Unlock(); return "", nil }, 5*time.Millisecond)
	}()
	time.Sleep(100 * time.Millisecond)
	if got := count(); got != 1 {
		t.Fatalf("with no test container Docker is asked once, was asked %d times", got)
	}
	Watch()
	for i := 0; i < 200 && count() < 3; i++ {
		time.Sleep(5 * time.Millisecond)
	}
	if count() < 3 {
		t.Fatal("it does not watch after a test started")
	}
	cancel()
	<-done
}

func TestStartsThatKeepComingDoNotPutTheWatchOff(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var mu sync.Mutex
	n := 0
	done := make(chan struct{})
	go func() {
		defer close(done)
		supervise(ctx, func(context.Context, ...string) (string, error) { mu.Lock(); n++; mu.Unlock(); return "", nil }, 100*time.Millisecond)
	}()
	for i := 0; i < 100; i++ {
		Watch()
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	if n < 4 {
		t.Fatalf("in a second with a start every 10 ms it looked %d times", n)
	}
}

func TestAServerWithoutDockerIsNotAskedAgainAndAgain(t *testing.T) {
	var calls []string
	if sweep(context.Background(), fake("", &exec.Error{Name: "docker", Err: exec.ErrNotFound}, &calls), time.Now()) {
		t.Error("there is nothing to watch without Docker")
	}
}
