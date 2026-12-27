//go:build dockerit

package testrun

import (
	"context"
	"encoding/json"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/opcatalog"
)

// The catalog's own scripts against a real Docker engine: what a test container can and cannot do, and what is left of it.

const itBase = "alpine:3.22"

func sh(t *testing.T, script string) string {
	t.Helper()
	out, _ := exec.Command("sh", "-c", script).CombinedOutput()
	return strings.TrimSpace(string(out))
}

func op(t *testing.T, name string, args map[string]string) string {
	t.Helper()
	b, _ := json.Marshal(args)
	script, err := opcatalog.Build(name, string(b))
	if err != nil {
		t.Fatal(err)
	}
	return sh(t, script)
}

func itImage(t *testing.T) string {
	t.Helper()
	if out, err := exec.Command("docker", "pull", "-q", itBase).CombinedOutput(); err != nil {
		t.Fatalf("pull: %s", out)
	}
	ref := sh(t, `docker image inspect -f '{{index .RepoDigests 0}}' `+itBase)
	if !strings.Contains(ref, "@sha256:") {
		t.Fatalf("no digest: %s", ref)
	}
	return ref
}

type attempt struct {
	t   *testing.T
	ids map[string]string
}

func start(t *testing.T, image, command string, timeoutSec int) attempt {
	t.Helper()
	a := attempt{t, map[string]string{"run": "it" + strconv.FormatInt(time.Now().UnixNano(), 36), "attempt": "1"}}
	words, _ := json.Marshal([]string{"sh", "-c", command})
	args := map[string]string{"image": image, "commit": strings.Repeat("a", 40), "command": string(words), "cpuMilli": "500", "memMb": "128", "scratchMb": "32", "pids": "64", "timeoutSec": strconv.Itoa(timeoutSec)}
	for k, v := range a.ids {
		args[k] = v
	}
	t.Cleanup(func() { a.op("test.cleanup") })
	if out := op(t, "test.start", args); !strings.Contains(out, "TUGRA_TEST started=1 revision=none") {
		t.Fatalf("start: %s\nthe engine's memory, pids and CPU quota limits: %s", out, sh(t, `docker info -f '{{.MemoryLimit}} {{.PidsLimit}} {{.CPUCfsQuota}}' 2>&1`))
	}
	if out := op(t, "test.start", args); !strings.Contains(out, "started=again") {
		t.Fatalf("the same attempt again: %s", out)
	}
	return a
}

func (a attempt) op(name string) string { return op(a.t, name, a.ids) }

func (a attempt) ended() string {
	a.t.Helper()
	for i := 0; i < 120; i++ {
		if s := a.op("test.status"); strings.Contains(s, "state=exited") {
			return s
		}
		time.Sleep(500 * time.Millisecond)
	}
	a.t.Fatal("the container did not end")
	return ""
}

func (a attempt) logs() string {
	return op(a.t, "test.logs", map[string]string{"run": a.ids["run"], "attempt": a.ids["attempt"], "tail": "200"})
}

func TestARealTestContainerIsIsolatedAndLeavesNothing(t *testing.T) {
	image := itImage(t)
	a := start(t, image, `id -u; ls -A /sys/class/net; ls /var/run/docker.sock 2>&1; touch /etc/x 2>&1; touch /tmp/x && echo scratch-ok; printf '#!/bin/sh\necho script-ran\n' >/tmp/s; cp /bin/busybox /tmp/busybox; chmod +x /tmp/s; /tmp/s; /tmp/busybox echo program-ran; wget -T 3 -qO- http://169.254.169.254/ 2>&1; grep CapEff /proc/self/status; exit 3`, 60)
	if s := a.ended(); !strings.Contains(s, "exit=3 oom=false") {
		t.Fatalf("status: %s", s)
	}
	out := a.logs()
	t.Log(out)
	for _, want := range []string{"65534", "Read-only file system", "scratch-ok", "script-ran", "program-ran", "docker.sock: No such file", "CapEff:\t0000000000000000"} {
		if !strings.Contains(out, want) {
			t.Errorf("the container's own view lacks %q", want)
		}
	}
	if strings.Contains(out, "eth0") {
		t.Error("the container has a network")
	}
	if s := a.op("test.cleanup"); s != "TUGRA_TEST containers=0 volumes=0 networks=0" {
		t.Fatalf("cleanup: %s", s)
	}
	if s := a.op("test.status"); s != "TUGRA_TEST state=missing" {
		t.Fatalf("after the cleanup: %s", s)
	}
	if s := a.op("test.cleanup"); s != "TUGRA_TEST containers=0 volumes=0 networks=0" {
		t.Fatalf("a second cleanup: %s", s)
	}
}

func TestARealTestContainerCannotTakeMoreMemoryThanItsLimit(t *testing.T) {
	a := start(t, itImage(t), `tail /dev/zero`, 60)
	if s := a.ended(); !strings.Contains(s, "oom=true") && !strings.Contains(s, "exit=137") {
		t.Fatalf("status: %s", s)
	}
}

func TestARealTestIsStoppedAtItsDeadlineWithoutTheHub(t *testing.T) {
	a := start(t, itImage(t), `sleep 300`, 10)
	if s := a.op("test.status"); !strings.Contains(s, "state=running") {
		t.Fatalf("status: %s", s)
	} else {
		t.Log(s) // cpuUsec and memPeak are read where the host's cgroups are visible
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	go supervise(ctx, run, time.Second)
	if s := a.ended(); !strings.Contains(s, "exit=137") {
		t.Fatalf("status: %s", s)
	}
}

func TestARealTestIsStoppedOnRequest(t *testing.T) {
	a := start(t, itImage(t), `sleep 300`, 300)
	if s := a.op("test.stop"); s != "TUGRA_TEST stopped=1" {
		t.Fatalf("stop: %s", s)
	}
	if s := a.op("test.status"); !strings.Contains(s, "state=exited") {
		t.Fatalf("status: %s", s)
	}
}
