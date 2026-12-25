// Package testrun keeps test containers inside their time limit without the hub: a hub that is down, or a connection that is cut, must not
// leave a test running on the server. The limit is a label of the container itself, so it also holds after the agent restarts.
package testrun

import (
	"context"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/opcatalog"
)

const (
	interval = 15 * time.Second
	// abandoned: an ended container the hub has not collected for this long after its deadline is removed.
	abandoned     = 24 * time.Hour
	dockerTimeout = 60 * time.Second
)

var wake = make(chan struct{}, 1)

// Watch says a test container is about to exist.
func Watch() {
	select {
	case wake <- struct{}{}:
	default:
	}
}

type container struct {
	name     string
	running  bool
	deadline time.Time
}

// parse reads `docker ps` lines "name<TAB>state<TAB>deadline". A line without a readable deadline counts as past it: every test container
// is made with one, so such a container is not something to keep.
func parse(out string) []container {
	var list []container
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(strings.TrimRight(line, "\r"), "\t")
		if len(f) != 3 || !strings.HasPrefix(f[0], "tugra-test-") {
			continue
		}
		sec, err := strconv.ParseInt(f[2], 10, 64)
		if err != nil {
			sec = 0
		}
		list = append(list, container{name: f[0], running: f[1] == "running" || f[1] == "paused" || f[1] == "restarting", deadline: time.Unix(sec, 0)})
	}
	return list
}

type docker func(ctx context.Context, args ...string) (string, error)

func run(ctx context.Context, args ...string) (string, error) {
	c, cancel := context.WithTimeout(ctx, dockerTimeout)
	defer cancel()
	out, err := exec.CommandContext(c, "docker", args...).Output()
	return string(out), err
}

// sweep stops what is past its deadline, removes what was abandoned, and says whether there is still something to watch.
func sweep(ctx context.Context, do docker, now time.Time) bool {
	out, err := do(ctx, "ps", "-a", "--filter", "label="+opcatalog.TestLabel+"=1", "--format", `{{.Names}}`+"\t"+`{{.State}}`+"\t"+`{{.Label "`+opcatalog.TestDeadlineLabel+`"}}`)
	if errors.Is(err, exec.ErrNotFound) {
		return false // no Docker here: no container either
	}
	if err != nil {
		return true // could not look: look again
	}
	left := false
	for _, c := range parse(out) {
		switch {
		case !c.running && now.After(c.deadline.Add(abandoned)):
			if _, err := do(ctx, "rm", "-f", "-v", c.name); err != nil {
				left = true
			}
		case c.running && now.After(c.deadline):
			_, _ = do(ctx, "kill", c.name)
			left = true
		default:
			left = true
		}
	}
	return left
}

// Supervise runs until ctx ends. It asks Docker once at start and then only while there is a test container.
func Supervise(ctx context.Context) {
	supervise(ctx, run, interval)
}

func supervise(ctx context.Context, do docker, every time.Duration) {
	watching := sweep(ctx, do, time.Now())
	quiet := 0 // the container of a run that is just starting is not there yet on the first look
	next := time.Now().Add(every)
	for {
		var tick <-chan time.Time
		if watching {
			tick = time.After(time.Until(next))
		}
		select {
		case <-ctx.Done():
			return
		case <-wake:
			if !watching {
				next = time.Now().Add(every)
			}
			watching, quiet = true, 8 // the next look stays where it is: starts that keep coming must not put it off
		case <-tick:
			next = time.Now().Add(every)
			watching = sweep(ctx, do, time.Now())
			if !watching && quiet > 0 {
				quiet--
				watching = true
			}
		}
	}
}
