//go:build dockerit

package migrate

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Real-Swarm gate with several nodes: needs a manager with at least one more active node (skipped otherwise). This node is made the busier
// one (it drains the others for a moment: only for a throwaway cluster), so Swarm places a service that is scaled back without a constraint on the other node; the helper's own start brings it back here.
func TestDockerITSwarmServiceComesBackToTheNodeOfItsData(t *testing.T) {
	docker, image := dockerHelper(t)
	self := dsh(t, docker, "info", "--format", "{{.Swarm.NodeID}}")
	var others []string
	if self == "" || exec.Command(docker, "node", "ls").Run() != nil {
		t.Skip("not a Swarm manager")
	}
	for _, id := range strings.Fields(dsh(t, docker, "node", "ls", "-q")) {
		if id != self {
			others = append(others, id)
		}
	}
	if len(others) == 0 {
		t.Skip("a cluster of one node")
	}
	ctx, env := context.Background(), dockerBaseEnv(os.LookupEnv)
	base := strings.ReplaceAll("vxit-n-"+shortRun(newRunID()), "_", "-")
	helper, plain, load := base+"-helper", base+"-plain", base+"-load"
	defer func() {
		for _, id := range others { // a failure in between must not leave them drained
			_ = exec.Command(docker, "node", "update", "--availability", "active", id).Run()
		}
		_ = exec.Command(docker, "service", "rm", helper, plain, load).Run()
		_ = exec.Command(docker, "volume", "rm", "-f", helper+"-data", plain+"-data").Run()
	}()
	for _, id := range others {
		dsh(t, docker, "node", "update", "--availability", "drain", id)
	}
	for _, name := range []string{helper, plain} {
		dsh(t, docker, "service", "create", "-q", "--name", name, "--mount", "type=volume,source="+name+"-data,target=/var/lib/postgresql/data", "--entrypoint", "sleep", image, "3600")
	}
	dsh(t, docker, "service", "create", "-q", "--name", load, "--replicas", "4", "--constraint", "node.id=="+self, "--entrypoint", "sleep", image, "3600")
	for _, id := range others {
		dsh(t, docker, "node", "update", "--availability", "active", id)
	}
	nodeOf := func(service string) string {
		t.Helper()
		for i := 0; i < 90; i++ {
			for _, id := range append([]string{self}, others...) {
				out, _ := exec.Command(docker, "node", "ps", id, "--filter", "desired-state=running", "--format", "{{.Name}} {{.CurrentState}}").Output()
				if strings.Contains(string(out), service+".1 Running") {
					return id
				}
			}
			time.Sleep(time.Second)
		}
		t.Fatalf("%s has no running task", service)
		return ""
	}
	v := &volRunner{dockerPath: docker, dockerEnv: env, c: &cli{stopTimeout: 30, restartOnFailure: true}, logf: t.Logf}
	src := map[string]*volSource{}
	for _, name := range []string{helper, plain} {
		if at := nodeOf(name); at != self {
			t.Fatalf("%s started on %s", name, at)
		}
		vs, err := ResolveVolume(ctx, dbVolTarget(name), "", docker, env)
		if err != nil {
			t.Fatal(err)
		}
		if err := v.requireLocalSwarm(ctx, vs); err != nil {
			t.Fatal(err)
		}
		if err := v.stopContainer(ctx, vs); err != nil {
			t.Fatal(err)
		}
		src[name] = vs
	}
	if err := v.scaleService(ctx, src[plain], 1); err != nil {
		t.Fatal(err)
	}
	if at := nodeOf(plain); at == self {
		t.Errorf("the plain scale stayed here: this test proves nothing")
	}
	v.startContainer(src[helper])
	if at := nodeOf(helper); at != self {
		t.Errorf("the helper started the service on %s, its data is on %s", at, self)
	}
	if got := dsh(t, docker, "service", "inspect", "--format", "{{json .Spec.TaskTemplate.Placement.Constraints}}", helper); got != `["node.id==`+self+`"]` {
		t.Errorf("constraints: %s", got)
	}
}
