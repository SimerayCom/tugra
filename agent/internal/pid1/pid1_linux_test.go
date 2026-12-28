//go:build linux

package pid1

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The test binary starts itself in two roles: "init" stands in for PID 1 (a child subreaper inherits orphans the same way, without a
// container), and "agent" is the child that init starts.
const (
	roleEnv = "TUGRA_PID1_TEST_ROLE"
	modeEnv = "TUGRA_PID1_TEST_MODE"

	prSetChildSubreaper = 36
)

func TestMain(m *testing.M) {
	switch os.Getenv(roleEnv) {
	case "init":
		if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0); errno != 0 {
			fmt.Fprintln(os.Stderr, "prctl:", errno)
			os.Exit(90)
		}
		os.Setenv(roleEnv, "agent") // replaced, not appended: of two entries with the same name a Go program reads the first
		code, err := run(os.Args, os.Environ())
		if err != nil {
			fmt.Fprintln(os.Stderr, "run:", err)
			os.Exit(91)
		}
		os.Exit(code)
	case "agent":
		os.Exit(agent(os.Getenv(modeEnv)))
	case "namespace":
		Supervise() // PID 1 never comes back from here
		if os.Getpid() == 1 {
			os.Exit(92)
		}
		os.Exit(42)
	}
	os.Exit(m.Run())
}

func agent(mode string) int {
	switch mode {
	case "exit":
		return 42
	case "args":
		fmt.Println(strings.Join(os.Args[1:], "|"))
		return 0
	case "killed":
		_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
		time.Sleep(10 * time.Second)
		return 93
	case "term":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
		defer stop()
		fmt.Println("ready")
		select {
		case <-ctx.Done():
			return 5
		case <-time.After(20 * time.Second):
			return 94
		}
	case "orphans":
		return orphans()
	}
	return 95
}

// orphans runs shells that each leave a background process behind and end with a status of their own. Every status has to arrive here, and
// every background process has to disappear from the process table.
func orphans() int {
	var left []int
	for i := 0; i < 20; i++ {
		want := i + 1
		out, err := exec.Command("sh", "-c", fmt.Sprintf("sleep 2 >/dev/null 2>&1 & echo $!; exit %d", want)).Output()
		var ee *exec.ExitError
		if !errors.As(err, &ee) || ee.ExitCode() != want {
			fmt.Printf("shell %d ended with %v\n", want, err)
			return 1
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(out)))
		if err != nil {
			fmt.Println("no pid:", err)
			return 1
		}
		left = append(left, pid)
	}
	// The last one still sleeps: it must have gone to init, or this test proves nothing.
	if pp := parentOf(left[len(left)-1]); pp != os.Getppid() {
		fmt.Printf("the orphan's parent is %d, not init (%d)\n", pp, os.Getppid())
		return 1
	}
	deadline := time.Now().Add(10 * time.Second)
	for _, pid := range left {
		for parentOf(pid) == os.Getppid() {
			if time.Now().After(deadline) {
				fmt.Printf("process %d is still in the process table\n", pid)
				return 1
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	return 0
}

// parentOf reads the parent from /proc/<pid>/stat; 0 when there is no such process. A dead process that nobody collected still has one.
func parentOf(pid int) int {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0
	}
	s := string(b)
	f := strings.Fields(s[strings.LastIndexByte(s, ')')+1:])
	if len(f) < 2 {
		return 0
	}
	pp, _ := strconv.Atoi(f[1])
	return pp
}

func initCommand(t *testing.T, mode string, args ...string) *exec.Cmd {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], args...)
	cmd.Env = append(os.Environ(), roleEnv+"=init", modeEnv+"="+mode)
	return cmd
}

func exitCode(t *testing.T, err error) int {
	t.Helper()
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		t.Fatalf("could not run: %v", err)
	}
	return ee.ExitCode()
}

func TestCollectsOrphansAndLeavesTheAgentsOwnChildrenAlone(t *testing.T) {
	out, err := initCommand(t, "orphans").CombinedOutput()
	if code := exitCode(t, err); code != 0 {
		t.Fatalf("exit code %d: %s", code, out)
	}
}

func TestPassesTheExitCodeOn(t *testing.T) {
	for mode, want := range map[string]int{"exit": 42, "killed": 128 + int(syscall.SIGKILL)} {
		out, err := initCommand(t, mode).CombinedOutput()
		if code := exitCode(t, err); code != want {
			t.Errorf("%s: exit code %d, want %d: %s", mode, code, want, out)
		}
	}
}

func TestPassesArgumentsOn(t *testing.T) {
	out, err := initCommand(t, "args", "--hub", "wss://hub.example.com/agent").Output()
	if code := exitCode(t, err); code != 0 {
		t.Fatalf("exit code %d", code)
	}
	if got := strings.TrimSpace(string(out)); got != "--hub|wss://hub.example.com/agent" {
		t.Fatalf("arguments: %q", got)
	}
}

// `docker stop` signals PID 1 only: the agent has to hear it at once, or every stop takes until Docker kills the container.
func TestForwardsAStop(t *testing.T) {
	cmd := initCommand(t, "term")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || strings.TrimSpace(line) != "ready" {
		t.Fatalf("the agent did not start: %q %v", line, err)
	}
	begin := time.Now()
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if code := exitCode(t, cmd.Wait()); code != 5 {
		t.Fatalf("exit code %d, want the one the agent chose after the signal (5)", code)
	}
	if took := time.Since(begin); took > 5*time.Second {
		t.Fatalf("the stop took %s", took)
	}
}

func TestSaysWhenNothingWasStarted(t *testing.T) {
	if _, err := run([]string{"not\x00valid"}, nil); err == nil {
		t.Fatal("an agent that could not be started must be reported, so the caller can go on without init")
	}
}

func TestDoesNothingWhenNotPID1(t *testing.T) {
	Supervise() // would end the test binary or start a second one
}

// The same through Supervise in a real PID namespace, where the kernel allows an unprivileged one.
func TestSuperviseAsPID1(t *testing.T) {
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), roleEnv+"=namespace")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWPID,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
	}
	out, err := cmd.CombinedOutput()
	var ee *exec.ExitError
	if err != nil && !errors.As(err, &ee) {
		t.Skipf("no PID namespace here: %v", err)
	}
	if code := exitCode(t, err); code != 42 {
		t.Fatalf("exit code %d, want 42 from the child: %s", code, out)
	}
}
