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

// Real-Swarm gate: needs a Swarm manager (skipped otherwise). A service the way Dokploy creates one: found by its name for a database and for
// a volume, scaled to zero with no container left, still found, and scaled back.
func TestDockerITSwarmServiceIsFoundStoppedAndRestored(t *testing.T) {
	docker, image := dockerHelper(t)
	if out, _ := exec.Command(docker, "info", "--format", "{{.Swarm.ControlAvailable}}").Output(); strings.TrimSpace(string(out)) != "true" {
		t.Skip("not a Swarm manager")
	}
	ctx, env := context.Background(), dockerBaseEnv(os.LookupEnv)
	name := "vxit-db-" + shortRun(newRunID())
	name = strings.ReplaceAll(name, "_", "-")
	defer exec.Command(docker, "volume", "rm", "-f", name+"-data").Run()
	defer exec.Command(docker, "service", "rm", name).Run()
	dsh(t, docker, "service", "create", "-q", "--name", name, "--env", "POSTGRES_PASSWORD=x", "--mount", "type=volume,source="+name+"-data,target=/var/lib/postgresql/data",
		"--entrypoint", "sleep", image, "3600")

	tg := dbVolTarget(name)
	src, err := Resolve(ctx, Target{ItemRef: "database:_:" + name, Kind: "database", Engine: "POSTGRES"}, "", docker, env)
	if err != nil || !strings.HasPrefix(src.Name, name+".1.") {
		t.Fatalf("database: %+v %v", src, err)
	}
	vs, err := ResolveVolume(ctx, tg, "", docker, env)
	if err != nil || !vs.State.Running || vs.VolumeName != name+"-data" {
		t.Fatalf("volume: %+v %v", vs, err)
	}
	v := &volRunner{dockerPath: docker, dockerEnv: env, c: &cli{stopTimeout: 30, restartOnFailure: true}, logf: t.Logf}
	if err := v.requireLocalSwarm(ctx, vs); err != nil {
		t.Fatalf("a service on this node: %v", err)
	}
	gone := *vs
	gone.VolumeName = name + "-never"
	if err := v.requireLocalSwarm(ctx, &gone); err != ErrNotFound {
		t.Fatalf("a volume that does not exist: %v", err)
	}
	if exec.Command(docker, "volume", "inspect", gone.VolumeName).Run() == nil {
		t.Fatal("the check created the volume")
	}
	if err := v.stopContainer(ctx, vs); err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * time.Second) // long enough for Swarm to have replaced a merely stopped task
	down, err := ResolveVolume(ctx, tg, "", docker, env)
	if err != nil || down.State.Running || down.ContainerID != vs.ContainerID || down.State.FinishedAt == vs.State.FinishedAt {
		t.Fatalf("stopped: %+v %v", down, err)
	}
	if err := VerifyQuiescent(ctx, docker, env, down); err != nil {
		t.Fatal(err)
	}
	v.startContainer(vs)
	for i := 0; i < 60; i++ {
		if _, err = Resolve(ctx, Target{ItemRef: "database:_:" + name, Kind: "database", Engine: "POSTGRES"}, "", docker, env); err == nil {
			return
		}
		time.Sleep(time.Second)
	}
	t.Fatalf("the service did not come back: %v", err)
}
