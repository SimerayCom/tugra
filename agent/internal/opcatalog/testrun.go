package opcatalog

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// Test runs: one attempt of a run is one container, tugra-test-<run>-<attempt>. The container gets no network, no volume, no Docker
// socket, no capability and no root, a read-only image, and hard CPU, memory, process and scratch limits; none of that is an argument.
// Every operation names one attempt and touches nothing else, so an operation of an older attempt cannot reach a newer one.

// TestCapability is the only capability a test.* operation runs under (default-off on the hub).
const TestCapability = "tests"

// The labels of a test container. TestDeadlineLabel holds the unix second it must be gone by (see internal/testrun).
const (
	TestLabel         = "tugra.test"
	TestDeadlineLabel = "tugra.test.deadline"
)

// TestOps lists the test operations (all part of Ops).
var TestOps = []string{"test.start", "test.status", "test.logs", "test.stop", "test.cleanup"}

// RequiredCapability is the capability an operation must be signed with, or "" when the hub's choice stands.
func RequiredCapability(op string) string {
	if strings.HasPrefix(op, "test.") {
		return TestCapability
	}
	// they read and change the host's sshd: never under a capability that was granted for something smaller
	if strings.HasPrefix(op, "ssh.") {
		return "patch"
	}
	if t, ok := template(op); ok {
		return t.Capability
	}
	return ""
}

var (
	testImageRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9._/:-]{0,254}@sha256:[0-9a-f]{64}$`)
	testCommitRe = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
)

const (
	testMaxWords      = 64
	testMaxCommandLen = 16 * 1024
	testMark          = "TUGRA_TEST"
	testNeedsDocker   = `docker info >/dev/null 2>&1 || { echo "` + testMark + ` refused=no-docker"; exit 1; }`
)

func testCommand(raw string) ([]string, error) {
	if len(raw) > testMaxCommandLen {
		return nil, fmt.Errorf("argument \"command\" is too long")
	}
	var words []string
	if err := json.Unmarshal([]byte(raw), &words); err != nil || len(words) == 0 || len(words) > testMaxWords || words[0] == "" {
		return nil, fmt.Errorf("argument \"command\" must be a JSON list of 1 to %d words", testMaxWords)
	}
	for _, w := range words {
		if strings.ContainsRune(w, 0) {
			return nil, fmt.Errorf("argument \"command\" holds a NUL byte")
		}
	}
	return words, nil
}

func testRun(op string, args map[string]string) (string, error) {
	keys := []string{"run", "attempt"}
	switch op {
	case "test.start":
		keys = append(keys, "image", "commit", "command", "cpuMilli", "memMb", "scratchMb", "pids", "timeoutSec")
	case "test.logs":
		keys = append(keys, "tail")
	}
	if err := only(args, keys...); err != nil {
		return "", err
	}
	if !appIDRe.MatchString(args["run"]) {
		return "", fmt.Errorf("argument \"run\" is not a run id")
	}
	attempt, err := intIn(args, "attempt", 1, 1000)
	if err != nil {
		return "", err
	}
	name := "tugra-test-" + args["run"] + "-" + strconv.Itoa(attempt)
	switch op {
	case "test.start":
		return testStart(name, args)
	case "test.status":
		return testStatus(name), nil
	case "test.logs":
		tail, err := intIn(args, "tail", 1, 2000)
		if err != nil {
			return "", err
		}
		return "docker logs --tail " + strconv.Itoa(tail) + " " + name + " 2>&1 | tail -c 60000", nil
	case "test.stop":
		return strings.Join([]string{testNeedsDocker, "docker stop -t 5 " + name + " >/dev/null 2>&1", `echo "` + testMark + ` stopped=1"`}, "\n"), nil
	default:
		return testCleanup(name, args), nil
	}
}

func testStart(name string, args map[string]string) (string, error) {
	if !testImageRe.MatchString(args["image"]) {
		return "", fmt.Errorf("argument \"image\" must be a repository with a sha256 digest")
	}
	if !testCommitRe.MatchString(args["commit"]) {
		return "", fmt.Errorf("argument \"commit\" is not a full commit id")
	}
	words, err := testCommand(args["command"])
	if err != nil {
		return "", err
	}
	limits := map[string]int{}
	for _, l := range []struct {
		key    string
		lo, hi int
	}{{"cpuMilli", 100, 256000}, {"memMb", 64, 1048576}, {"scratchMb", 16, 1048576}, {"pids", 16, 32768}, {"timeoutSec", 10, 21600}} {
		n, err := intIn(args, l.key, l.lo, l.hi)
		if err != nil {
			return "", err
		}
		limits[l.key] = n
	}
	if limits["scratchMb"] > limits["memMb"] {
		return "", fmt.Errorf("argument \"scratchMb\" is larger than the memory it is part of")
	}
	quoted := make([]string, 0, len(words))
	for _, w := range words {
		quoted = append(quoted, shq(w))
	}
	mem := strconv.Itoa(limits["memMb"]) + "m"
	image := shq(args["image"])
	run := strings.Join([]string{
		"docker run -d --pull never --name " + name,
		"--label " + TestLabel + "=1 --label tugra.test.run=" + args["run"] + " --label tugra.test.attempt=" + args["attempt"],
		"--label tugra.test.revision=$R --label " + TestDeadlineLabel + "=$(( $(date +%s) + " + strconv.Itoa(limits["timeoutSec"]) + " ))",
		"--network none --hostname tugra-test --read-only --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges",
		fmt.Sprintf("--cpus %d.%03d", limits["cpuMilli"]/1000, limits["cpuMilli"]%1000),
		"--memory " + mem + " --memory-swap " + mem + " --pids-limit " + strconv.Itoa(limits["pids"]) + " --ulimit core=0",
		// exec: Docker's default for a tmpfs is noexec, and go test, cargo test and others build a program here and run it
		"--tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777,size=" + strconv.Itoa(limits["scratchMb"]) + "m -e HOME=/tmp",
		"--restart no --no-healthcheck --log-driver json-file --log-opt max-size=5m --log-opt max-file=1",
		"--entrypoint " + quoted[0] + " " + image,
	}, " ")
	if len(quoted) > 1 {
		run += " " + strings.Join(quoted[1:], " ")
	}
	refuse := func(why string) string { return `{ echo "` + testMark + ` refused=` + why + `"; exit 1; }` }
	return strings.Join([]string{
		testNeedsDocker,
		// asked again for the same attempt (the hub restarted, or the answer was lost): it is already there and never runs twice
		`S=$(docker container inspect -f '{{.State.Status}} {{index .Config.Labels "tugra.test.revision"}}' ` + name + ` 2>/dev/null)`,
		`case "$S" in "") ;;`,
		// made, but its start failed and that answer was lost: it never ran
		`"created "*) docker rm -f -v ` + name + ` >/dev/null 2>&1 ;;`,
		`*) echo "` + testMark + ` started=again revision=${S#* }"; exit 0 ;; esac`,
		`[ "$(docker info -f '{{.MemoryLimit}} {{.PidsLimit}} {{.CPUCfsQuota}}' 2>/dev/null)" = "true true true" ] || ` + refuse("no-limits"),
		`I=$(docker image inspect -f '{{len .Config.Volumes}} {{index .Config.Labels "org.opencontainers.image.revision"}}' ` + image + ` 2>/dev/null) || ` + refuse("image-missing"),
		// a volume the image declares would be written on the server's own disk, with no limit
		`[ "${I%% *}" = 0 ] || ` + refuse("image-volumes"),
		`case "${I#* }" in ""|"<no value>") R=none ;; ` + args["commit"] + `) R=match ;; *) echo "` + testMark + ` refused=revision-mismatch"; exit 1 ;; esac`,
		`E=$(` + run + ` 2>&1 >/dev/null) || { case "$E" in *"is already in use"*) echo "` + testMark + ` started=again revision=$R"; exit 0 ;; esac; echo "` + testMark + ` refused=start-failed"; printf '%s\n' "$E" | tail -c 2000; exit 1; }`,
		`echo "` + testMark + ` started=1 revision=$R"`,
	}, "\n"), nil
}

func testStatus(name string) string {
	return strings.Join([]string{
		`S=$(docker container inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.State.StartedAt}} {{.State.FinishedAt}} {{.Id}} {{index .Config.Labels "` + TestDeadlineLabel + `"}}' ` + name + ` 2>/dev/null) || {`,
		`  ` + testNeedsDocker,
		`  echo "` + testMark + ` state=missing"; exit 0`,
		`}`,
		`set -- $S`,
		`C=; M=`,
		`if [ "$1" = running ]; then`,
		`  for D in /sys/fs/cgroup/system.slice/docker-$6.scope /sys/fs/cgroup/docker/$6 /sys/fs/cgroup/user.slice/user-*.slice/user@*.service/*/docker-$6.scope; do`,
		`    [ -r "$D/cpu.stat" ] || continue`,
		`    C=$(awk '$1=="usage_usec"{print $2}' "$D/cpu.stat" 2>/dev/null); M=$(cat "$D/memory.peak" 2>/dev/null); break`,
		`  done`,
		`fi`,
		`echo "` + testMark + ` state=$1 exit=$2 oom=$3 started=$4 finished=$5 deadline=$7 cpuUsec=$C memPeak=$M"`,
	}, "\n")
}

// testCleanup removes the attempt's container and then counts what of it is still there. It answers with the count, never with a guess:
// when Docker cannot be asked it says so and exits 1, and the hub keeps the room reserved.
func testCleanup(name string, args map[string]string) string {
	labels := "--filter label=tugra.test.run=" + args["run"] + " --filter label=tugra.test.attempt=" + args["attempt"]
	ask := `|| { echo "` + testMark + ` refused=no-docker"; exit 1; }`
	return strings.Join([]string{
		testNeedsDocker,
		`V=$(docker container inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' ` + name + ` 2>/dev/null)`,
		`docker rm -f -v ` + name + ` >/dev/null 2>&1`,
		`L=$(docker ps -aq ` + labels + `) ` + ask,
		`N=$(docker network ls -q ` + labels + `) ` + ask,
		`W=0; for v in $V; do docker volume inspect "$v" >/dev/null 2>&1 && W=$((W+1)); done`,
		testNeedsDocker,
		`echo "` + testMark + ` containers=$(printf '%s' "$L" | grep -c .) volumes=$W networks=$(printf '%s' "$N" | grep -c .)"`,
	}, "\n")
}
