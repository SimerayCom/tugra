package opcatalog

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	testDigest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testSha    = "0123456789abcdef0123456789abcdef01234567"
)

func startArgs(change map[string]string) string {
	a := map[string]string{"run": "crun1", "attempt": "1", "image": "ghcr.io/x/tests@" + testDigest, "commit": testSha, "command": `["pnpm","test","it's; $(id)"]`,
		"cpuMilli": "1500", "memMb": "2048", "scratchMb": "512", "pids": "256", "timeoutSec": "600"}
	for k, v := range change {
		if v == "-" {
			delete(a, k)
		} else {
			a[k] = v
		}
	}
	b, _ := json.Marshal(a)
	return string(b)
}

// withDocker runs a catalog script with a stand-in `docker` first in PATH: a shell body that sees the arguments, and logs each call.
func withDocker(t *testing.T, script, body string) (string, int, string) {
	t.Helper()
	dir := t.TempDir()
	log := filepath.Join(dir, "calls")
	stub := "#!/bin/sh\nfor a in \"$@\"; do printf '[%s]' \"$a\" >> " + log + "; done; echo >> " + log + "\n" + body + "\n"
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	calls, _ := os.ReadFile(log)
	return string(out), code, string(calls)
}

func build(t *testing.T, op, args string) string {
	t.Helper()
	s, err := Build(op, args)
	if err != nil {
		t.Fatalf("%s: %v", op, err)
	}
	return s
}

// A worker that has the image and no container of the attempt yet. REV is the revision the image names.
const readyWorker = `case "$1 $2" in
"info -f") echo "true true true";;
"info "*) :;;
"container inspect") exit 1;;
"image inspect") echo "0 $REV";;
"run -d") echo cid;;
esac`

func TestATestStartsWithoutNetworkRootOrSocketAndInsideItsLimits(t *testing.T) {
	out, code, calls := withDocker(t, build(t, "test.start", startArgs(nil)), "REV="+testSha+"\n"+readyWorker)
	if code != 0 || !strings.Contains(out, "TUGRA_TEST started=1 revision=match") {
		t.Fatalf("exit %d: %s", code, out)
	}
	run := ""
	for _, l := range strings.Split(calls, "\n") {
		if strings.HasPrefix(l, "[run]") {
			run = l
		}
	}
	for _, want := range []string{"[--pull][never]", "[--name][tugra-test-crun1-1]", "[--network][none]", "[--hostname][tugra-test]", "[--read-only]", "[--user][65534:65534]", "[--cap-drop][ALL]", "[--security-opt][no-new-privileges]",
		"[--cpus][1.500]", "[--memory][2048m][--memory-swap][2048m]", "[--pids-limit][256]", "[--tmpfs][/tmp:rw,exec,nosuid,nodev,mode=1777,size=512m]", "[--entrypoint][pnpm][ghcr.io/x/tests@" + testDigest + "][test][it's; $(id)]"} {
		if !strings.Contains(run, want) {
			t.Errorf("docker run lacks %s:\n%s", want, run)
		}
	}
	for _, never := range []string{"docker.sock", "--privileged", "[-v]", "--volume", "--mount", "--cap-add", "--env-file"} {
		if strings.Contains(run, never) {
			t.Errorf("docker run holds %s:\n%s", never, run)
		}
	}
}

func TestATestStartIsRefusedWithAReason(t *testing.T) {
	for name, c := range map[string]struct{ docker, want string }{
		"docker is down":                 {`exit 1`, "refused=no-docker"},
		"the engine cannot limit":        {`case "$1 $2" in "info -f") echo "true false true";; "container inspect") exit 1;; esac`, "refused=no-limits"},
		"the image is not there":         {`case "$1 $2" in "info -f") echo "true true true";; "container inspect"|"image inspect") exit 1;; esac`, "refused=image-missing"},
		"the image declares volumes":     {`case "$1 $2" in "info -f") echo "true true true";; "container inspect") exit 1;; "image inspect") echo "1 ";; esac`, "refused=image-volumes"},
		"the image is of another commit": {"REV=ffffffffffffffffffffffffffffffffffffffff\n" + readyWorker, "refused=revision-mismatch"},
		"the container does not start":   {strings.Replace("REV=\n"+readyWorker, "echo cid", "echo no such file >&2; exit 127", 1), "refused=start-failed\nno such file"},
	} {
		out, code, calls := withDocker(t, build(t, "test.start", startArgs(nil)), c.docker)
		if code != 1 || !strings.Contains(out, "TUGRA_TEST "+c.want) || strings.Contains(out, "started=") {
			t.Errorf("%s: exit %d: %s", name, code, out)
		}
		if c.want != "refused=start-failed\nno such file" && strings.Contains(calls, "[run]") {
			t.Errorf("%s: a container was started", name)
		}
	}
}

func TestAnImageWithoutARevisionStartsAndSaysSo(t *testing.T) {
	for _, rev := range []string{"", `"<no value>"`} {
		out, code, _ := withDocker(t, build(t, "test.start", startArgs(nil)), "REV="+rev+"\n"+readyWorker)
		if code != 0 || !strings.Contains(out, "started=1 revision=none") {
			t.Errorf("REV=%s: exit %d: %s", rev, code, out)
		}
	}
}

func TestTheSameAttemptAskedForAgainNeverRunsTwice(t *testing.T) {
	out, code, calls := withDocker(t, build(t, "test.start", startArgs(nil)), `case "$1 $2" in "container inspect") echo running match;; esac`)
	if code != 0 || !strings.Contains(out, "TUGRA_TEST started=again revision=match") || strings.Contains(calls, "[run]") {
		t.Fatalf("exit %d: %s\n%s", code, out, calls)
	}
	// made by another start between the look and the run
	out, code, _ = withDocker(t, build(t, "test.start", startArgs(nil)), strings.Replace("REV=\n"+readyWorker, "echo cid", `echo 'Conflict. The container name "/tugra-test-crun1-1" is already in use by container "x".' >&2; exit 125`, 1))
	if code != 0 || !strings.Contains(out, "TUGRA_TEST started=again revision=none") {
		t.Fatalf("a name in use: exit %d: %s", code, out)
	}
	// one that was made but never started is made anew
	out, code, calls = withDocker(t, build(t, "test.start", startArgs(nil)), strings.Replace("REV=\n"+readyWorker, `"container inspect") exit 1`, `"container inspect") echo created none`, 1))
	if code != 0 || !strings.Contains(out, "started=1") || !strings.Contains(calls, "[rm][-f][-v][tugra-test-crun1-1]") || !strings.Contains(calls, "[run]") {
		t.Fatalf("a container that never started: exit %d: %s\n%s", code, out, calls)
	}
}

func TestTestArgumentsOutsideTheirRuleAreRefused(t *testing.T) {
	for name, change := range map[string]map[string]string{
		"a tag":                 {"image": "ghcr.io/x/tests:latest"},
		"an option as an image": {"image": "--privileged@" + testDigest},
		"a short commit":        {"commit": "0123456"},
		"a shell as a run id":   {"run": "a;id"},
		"attempt zero":          {"attempt": "0"},
		"a command in one text": {"command": "pnpm test"},
		"no command":            {"command": "[]"},
		"a NUL in the command":  {"command": `["a\u0000b"]`},
		"no memory limit":       {"memMb": "0"},
		"more scratch than RAM": {"scratchMb": "4096"},
		"no time limit":         {"timeoutSec": "0"},
		"a missing limit":       {"pids": "-"},
		"an extra option":       {"network": "host"},
	} {
		if s, err := Build("test.start", startArgs(change)); err == nil {
			t.Errorf("%s was accepted:\n%s", name, s)
		}
	}
	if _, err := Build("test.logs", `{"run":"crun1","attempt":"1","tail":"999999"}`); err == nil {
		t.Error("an unbounded tail was accepted")
	}
}

func TestTestStatusSaysMissingOnlyWhenDockerAnswered(t *testing.T) {
	status := build(t, "test.status", `{"run":"crun1","attempt":"2"}`)
	out, code, calls := withDocker(t, status, `[ "$1" = info ] || exit 1`)
	if code != 0 || strings.TrimSpace(out) != "TUGRA_TEST state=missing" || !strings.Contains(calls, "tugra-test-crun1-2") {
		t.Fatalf("gone: exit %d: %s", code, out)
	}
	if out, code, _ = withDocker(t, status, `exit 1`); code != 1 || strings.TrimSpace(out) != "TUGRA_TEST refused=no-docker" {
		t.Fatalf("docker down: exit %d: %s", code, out)
	}
	out, _, _ = withDocker(t, status, `echo "exited 3 false 2026-01-01T00:00:00Z 2026-01-01T00:01:00Z cid 1767225660"`)
	if !strings.Contains(out, "state=exited exit=3 oom=false started=2026-01-01T00:00:00Z finished=2026-01-01T00:01:00Z deadline=1767225660") {
		t.Fatalf("ended: %s", out)
	}
}

func TestTestCleanupCountsWhatIsLeftAndNeverGuesses(t *testing.T) {
	cleanup := build(t, "test.cleanup", `{"run":"crun1","attempt":"1"}`)
	out, code, calls := withDocker(t, cleanup, `[ "$1 $2" != "container inspect" ]`)
	if code != 0 || strings.TrimSpace(out) != "TUGRA_TEST containers=0 volumes=0 networks=0" {
		t.Fatalf("clean: exit %d: %s", code, out)
	}
	if !strings.Contains(calls, "[rm][-f][-v][tugra-test-crun1-1]") || strings.Contains(calls, "prune") {
		t.Fatalf("it must remove its own container and nothing else:\n%s", calls)
	}
	out, _, _ = withDocker(t, cleanup, `case "$1 $2" in "container inspect") echo "vol1 ";; "rm -f") exit 1;; "ps -aq") echo cid;; esac`)
	if strings.TrimSpace(out) != "TUGRA_TEST containers=1 volumes=1 networks=0" {
		t.Fatalf("stuck: %s", out)
	}
	for name, body := range map[string]string{"docker is down": `exit 1`, "docker stops answering": `[ "$1" != ps ]`} {
		if out, code, _ = withDocker(t, cleanup, body); code != 1 || strings.Contains(out, "containers=") {
			t.Errorf("%s: exit %d: %s", name, code, out)
		}
	}
}

func TestTestOperationsBelongToTheirOwnCapability(t *testing.T) {
	known := strings.Join(Ops, " ")
	for _, op := range TestOps {
		if RequiredCapability(op) != "tests" || !strings.Contains(known, op) {
			t.Errorf("%s: capability %q", op, RequiredCapability(op))
		}
	}
	for _, op := range Ops {
		if strings.HasPrefix(op, "ssh.") && RequiredCapability(op) != "patch" {
			t.Errorf("%s: capability %q", op, RequiredCapability(op))
		}
	}
	if RequiredCapability("cleanup.prune") != "" {
		t.Error("the other operations keep the hub's capability")
	}
}
