package migrate

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

const (
	swarmSvc    = "shop-web-k3x9qa"
	swarmSvcID  = "q1w2e3r4t5y6u7i8o9p0a1s2d"
	swarmNodeID = "n1o2d3e4n5o6d7e8n9o0d1e2n"
)

// fakeSwarm is one Dokploy-style service: its spec, its replica count and its task containers.
type fakeSwarm struct {
	name, image, mounts string
	mode                string // the Mode JSON; "" = replicated with `replicas`
	replicas            int
	tasks               []string // "<64-hex id>\t<state>"
	version             int
	lingers             int // polls the last task survives a scale to zero
	scaleErr            error
	scales              []string
	nodes               int  // cluster size; 0 = a single node
	away                bool // the tasks run on another node
	noVolume            bool // the named volume does not exist on this node
	noNodeID            bool // docker info does not name this node
	updateErr           error
	updates             []string
}

func (s *fakeSwarm) answer(argv []string) ([]byte, string, error, bool) {
	line := strings.Join(argv[1:], " ")
	switch {
	case strings.HasPrefix(line, "node ls"):
		return []byte(strings.Repeat("n0de\n", max(1, s.nodes))), "", nil, true
	case strings.HasPrefix(line, "info "):
		if s.noNodeID {
			return []byte("\n"), "", nil, true
		}
		return []byte(swarmNodeID + "\n"), "", nil, true
	case strings.HasPrefix(line, "service update"):
		s.updates = append(s.updates, line)
		if s.updateErr == nil {
			_, _ = fmt.Sscanf(argv[len(argv)-2], "--replicas=%d", &s.replicas)
			s.version++
		}
		return nil, "", s.updateErr, true
	case strings.HasPrefix(line, "volume inspect"):
		if s.noVolume {
			return nil, "no such volume", fmt.Errorf("exit 1"), true
		}
		return []byte(argv[len(argv)-1] + "\n"), "", nil, true
	case strings.HasPrefix(line, "service inspect"):
		if argv[len(argv)-1] != s.name {
			return nil, "no such service", fmt.Errorf("exit 1"), true
		}
		mode := s.mode
		if mode == "" {
			mode = fmt.Sprintf(`{"Replicated":{"Replicas":%d}}`, s.replicas)
		}
		return []byte(fmt.Sprintf(`{"ID":%q,"CreatedAt":"2026-11-01T00:00:00Z","UpdatedAt":"2026-11-02T00:00:0%dZ","Spec":{"Name":%q,"Mode":%s,"TaskTemplate":{"ContainerSpec":{"Image":%q,"Mounts":%s}}}}`,
			swarmSvcID, s.version, s.name, mode, s.image, s.mounts)), "", nil, true
	case strings.HasPrefix(line, "service scale"):
		s.scales = append(s.scales, argv[len(argv)-1])
		var id string
		n := 0
		id, _, _ = strings.Cut(argv[len(argv)-1], "=")
		_, _ = fmt.Sscanf(argv[len(argv)-1], id+"=%d", &n)
		s.replicas, s.version = n, s.version+1
		return nil, "", s.scaleErr, true
	case strings.Contains(line, "label="+swarmServiceLabel+"="):
		if contains(argv, "-q") {
			switch {
			case s.away:
				return nil, "", nil, true
			case s.replicas > 0:
				return []byte(strings.Repeat(appCtrID+"\n", s.replicas)), "", nil, true
			case s.lingers > 0:
				s.lingers--
				return []byte(appCtrID + "\n"), "", nil, true
			}
			return nil, "", nil, true
		}
		var b strings.Builder
		for _, t := range s.tasks {
			b.WriteString(t + "\t" + s.name + "\n")
		}
		return []byte(b.String()), "", nil, true
	}
	return nil, "", nil, false
}

func webService() *fakeSwarm {
	return &fakeSwarm{name: swarmSvc, image: "ghcr.io/x/web:1@sha256:abc", replicas: 2, mounts: `[{"Type":"volume","Source":"shop-web-data","Target":"/var/www/data"},{"Type":"bind","Source":"/srv/media","Target":"/media"}]`}
}

func swarmVolRow(appRow string) string { return strings.ReplaceAll(appRow, "5f3a9c", swarmSvc) }

func withSwarmDB(t *testing.T, s *fakeSwarm, inspected fakeContainer) {
	t.Helper()
	withFakeDocker(t, []fakeContainer{inspected})
	inner := runDocker
	runDocker = func(ctx context.Context, argv []string, env []string) ([]byte, string, error) {
		if out, stderr, err, ok := s.answer(argv); ok {
			return out, stderr, err
		}
		out, stderr, err := inner(ctx, argv, env)
		return []byte(strings.Replace(string(out), `"Labels":{}`, `"Labels":{"`+swarmServiceLabel+`":"`+s.name+`"}`, 1)), stderr, err
	}
}

func TestResolveFindsTheRunningSwarmTaskOfADatabase(t *testing.T) {
	task := fakeContainer{id: pgID, name: "shop-db-a1b2c3.1.x9y8z7", image: "postgres:16@sha256:abc", running: true}
	for name, c := range map[string]struct {
		tasks []string
		want  error
	}{
		"one running task among old ones": {[]string{otherID + "\texited", pgID + "\trunning"}, nil},
		"two running tasks":               {[]string{otherID + "\trunning", pgID + "\trunning"}, ErrAmbiguous},
		"scaled to zero, old task left":   {[]string{otherID + "\texited"}, ErrNotRunning},
		"no such service":                 {nil, ErrNotFound},
	} {
		withSwarmDB(t, &fakeSwarm{name: "shop-db-a1b2c3", tasks: c.tasks}, task)
		src, err := Resolve(context.Background(), dbTarget("shop-db-a1b2c3", "POSTGRES"), "", "docker", nil)
		if !errors.Is(err, c.want) || (c.want == nil && (err != nil || src.ID != pgID)) {
			t.Errorf("%s: %+v %v", name, src, err)
		}
	}
}

func TestResolveRefusesDokploysOwnDatabase(t *testing.T) {
	own := fakeContainer{id: pgID, name: "dokploy-postgres.1.x9y8z7", image: "postgres:16", running: true}
	s := &fakeSwarm{name: "dokploy-postgres", tasks: []string{pgID + "\trunning"}}
	withSwarmDB(t, s, own)
	if _, err := Resolve(context.Background(), dbTarget("dokploy-postgres", "POSTGRES"), "", "docker", nil); err == nil {
		t.Error("the control-plane database resolved by its reference")
	}
	// --map to the task container: only the service label tells what it is
	if _, err := Resolve(context.Background(), dbTarget("shop-db-a1b2c3", "POSTGRES"), "dokploy-postgres.1.x9y8z7", "docker", nil); err != ErrForbidden {
		t.Errorf("--map to the control-plane database: %v", err)
	}
	(&volDocker{swarm: &fakeSwarm{name: "dokploy-postgres", mounts: webService().mounts, replicas: 1}}).install(t)
	if _, err := ResolveVolume(context.Background(), appVolTarget("dokploy-postgres"), "", "docker", nil); err == nil {
		t.Error("the control-plane volume resolved")
	}
}

func TestResolveVolumeReadsTheSwarmService(t *testing.T) {
	d := &volDocker{swarm: webService()}
	d.install(t)
	tg := appVolTarget(swarmSvc)
	vs, err := ResolveVolume(context.Background(), tg, "", "docker", nil)
	if err != nil {
		t.Fatal(err)
	}
	if vs.VolumeName != "shop-web-data" || !vs.State.Running || vs.Image != "ghcr.io/x/web:1" || vs.ImageID != "sha256:abc" || !hex64Re.MatchString(vs.ContainerID) {
		t.Errorf("%+v", vs)
	}
	tg.Dest.MountPath = "/media"
	if vs, err := ResolveVolume(context.Background(), tg, "", "docker", nil); err != nil || vs.MountType != "bind" || vs.HostPath != "/srv/media" {
		t.Errorf("bind: %+v %v", vs, err)
	}
	tg.Dest.MountPath = "/nope"
	if _, err := ResolveVolume(context.Background(), tg, "", "docker", nil); err != ErrNotFound {
		t.Errorf("absent mount: %v", err)
	}
	d.swarm.mode, tg.Dest.MountPath = `{"Global":{}}`, "/var/www/data"
	if _, err := ResolveVolume(context.Background(), tg, "", "docker", nil); err == nil {
		t.Error("a global service cannot be scaled to zero and must be refused")
	}
}

func TestVolumeRunScalesASwarmServiceToZeroAndLeavesItThereAfterCopy(t *testing.T) {
	swarmPoll = time.Millisecond
	hub := streamHubWith(t, withPolicy(swarmVolRow(appRow)))
	d := &volDocker{swarm: webService(), invOut: invFor(3000)}
	d.swarm.lingers = 2
	out, code, _ := runStream(t, hub, d, streamBytes(3000), "--stop-source")
	if code != exitOK || out.Items[0].State != "volume-applied" {
		t.Fatalf("code=%d %+v", code, out.Items)
	}
	if got := strings.Join(d.swarm.scales, " "); got != swarmSvcID+"=0" {
		t.Errorf("scale calls: %s", got)
	}
	if d.swarm.lingers != 0 {
		t.Errorf("the copy began while a task was still running (%d polls left)", d.swarm.lingers)
	}
	if len(d.stopCalls) != 0 || len(d.startCalls) != 0 {
		t.Errorf("Swarm replaces a stopped task: stop=%v start=%v", d.stopCalls, d.startCalls)
	}
}

func TestVolumeRunScalesASwarmServiceBackWhenTheCopyFails(t *testing.T) {
	swarmPoll = time.Millisecond
	want := swarmSvcID + "=0 " + swarmSvcID + "=2"
	hub := streamHubWith(t, withPolicy(swarmVolRow(appRow)))
	hub.beginStatus, hub.beginBody = 409, `{"message":"vx-disk-insufficient"}`
	d := &volDocker{swarm: webService(), invOut: invFor(3000)}
	if out, code, _ := runStream(t, hub, d, streamBytes(3000), "--stop-source"); code != exitPartial || strings.Join(d.swarm.scales, " ") != want {
		t.Errorf("code=%d %+v scales=%v", code, out.Items, d.swarm.scales)
	}
	// the scale itself reports an error after it may have been accepted
	hub = streamHubWith(t, withPolicy(swarmVolRow(appRow)))
	d = &volDocker{swarm: webService(), invOut: invFor(3000)}
	d.swarm.scaleErr = errors.New("exit 1")
	if out, _, _ := runStream(t, hub, d, streamBytes(3000), "--stop-source"); out.Items[0].State != "failed" || strings.Join(d.swarm.scales, " ") != want {
		t.Errorf("%+v scales=%v", out.Items, d.swarm.scales)
	}
}

func TestVolumeRunLeavesARunningSwarmServiceAloneWithoutStopSource(t *testing.T) {
	hub := streamHubWith(t, withPolicy(swarmVolRow(appRow)))
	d := &volDocker{swarm: webService(), invOut: invFor(10)}
	out, _, _ := runStream(t, hub, d, streamBytes(10))
	if out.Items[0].State != "volume-skipped-running" || len(d.swarm.scales) != 0 {
		t.Errorf("%+v scales=%v", out.Items, d.swarm.scales)
	}
}

// The data of a service is copied only when it is proven to be on this node: mounting a missing volume would create it, and the copy of that
// empty volume would be reported as complete while the service stays down.
func TestVolumeRunRefusesASwarmServiceThatIsNotOnThisNode(t *testing.T) {
	swarmPoll = time.Millisecond
	for name, c := range map[string]struct {
		set    func(*fakeSwarm)
		copied bool
		reason string
	}{
		"its tasks run on another node":          {func(s *fakeSwarm) { s.nodes, s.away = 3, true }, false, "not-on-this-node"},
		"stopped in a cluster of several nodes":  {func(s *fakeSwarm) { s.nodes, s.replicas = 2, 0 }, false, "scale-the-service-up-and-rerun"},
		"one node, but the volume never existed": {func(s *fakeSwarm) { s.replicas, s.noVolume = 0, true }, false, "unresolved"},
		"several nodes, every task on this one":  {func(s *fakeSwarm) { s.nodes = 3 }, true, ""},
		"stopped on a single node":               {func(s *fakeSwarm) { s.replicas = 0 }, true, ""},
	} {
		hub := streamHubWith(t, withPolicy(swarmVolRow(appRow)))
		d := &volDocker{swarm: webService(), invOut: invFor(3000)}
		c.set(d.swarm)
		out, _, _ := runStream(t, hub, d, streamBytes(3000), "--stop-source")
		if c.copied {
			if out.Items[0].State != "volume-applied" {
				t.Errorf("%s: %+v", name, out.Items)
			}
			continue
		}
		if out.Items[0].State != "volume-source-missing" || !strings.Contains(fmt.Sprintf("%+v", out.Items[0]), c.reason) || len(d.swarm.scales) != 0 || len(d.runCalls) != 0 {
			t.Errorf("%s: %+v scales=%v helper runs=%d", name, out.Items, d.swarm.scales, len(d.runCalls))
		}
	}
}

// With several nodes Swarm may start a service that is scaled back on another node, on a new empty volume: it is pinned to the node that holds
// its data, and one that cannot be pinned is left down for its owner.
func TestASwarmServiceIsStartedAgainOnTheNodeThatHoldsItsData(t *testing.T) {
	swarmPoll = time.Millisecond
	scaled := swarmSvcID + "=0"
	pinned := "service update --detach --constraint-add node.id==" + swarmNodeID + " --replicas=2 " + swarmSvcID
	for name, c := range map[string]struct {
		set             func(*fakeSwarm)
		scales, updates string
		replicas        int
	}{
		"single node":                       {func(s *fakeSwarm) {}, scaled + " " + swarmSvcID + "=2", "", 2},
		"several nodes":                     {func(s *fakeSwarm) { s.nodes = 3 }, scaled, pinned, 2},
		"several nodes, the pin is refused": {func(s *fakeSwarm) { s.nodes, s.updateErr = 3, errors.New("exit 1") }, scaled, pinned, 0},
	} {
		s := webService()
		c.set(s)
		d := &volDocker{swarm: s}
		d.install(t)
		var log strings.Builder
		v := &volRunner{dockerPath: "docker", c: &cli{restartOnFailure: true}, logf: func(f string, a ...any) { fmt.Fprintf(&log, f+"\n", a...) }}
		vs, err := ResolveVolume(context.Background(), appVolTarget(swarmSvc), "", "docker", nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := v.requireLocalSwarm(context.Background(), vs); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if err := v.stopContainer(context.Background(), vs); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		v.startContainer(vs)
		if got := strings.Join(s.scales, " "); got != c.scales || strings.Join(s.updates, " ") != c.updates || s.replicas != c.replicas {
			t.Errorf("%s: scales=%q updates=%q replicas=%d", name, got, s.updates, s.replicas)
		}
		if told := strings.Contains(log.String(), "pinned"); told != (c.updates != "" && c.replicas > 0) {
			t.Errorf("%s: log %q", name, log.String())
		}
		// by hand, a plain scale could start it on another node too: the message gives the command that does not
		byHand := "docker service update --constraint-add node.id==" + swarmNodeID + " --replicas=2 " + swarmSvcID
		if strings.Contains(log.String(), byHand) != (c.replicas == 0) {
			t.Errorf("%s: log %q", name, log.String())
		}
	}

	// a stop that was refused leaves the service running: pinning it would restart its tasks
	s := webService()
	s.nodes = 3
	d := &volDocker{swarm: s}
	d.install(t)
	v := &volRunner{dockerPath: "docker", c: &cli{}, logf: t.Logf}
	vs, err := ResolveVolume(context.Background(), appVolTarget(swarmSvc), "", "docker", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := v.requireLocalSwarm(context.Background(), vs); err != nil {
		t.Fatal(err)
	}
	v.startContainer(vs)
	if len(s.updates) != 0 || s.replicas != 2 {
		t.Errorf("a running service was updated: %v", s.updates)
	}
}

func TestVolumeRunDoesNotStopASwarmServiceItCouldNotStartAgainHere(t *testing.T) {
	hub := streamHubWith(t, withPolicy(swarmVolRow(appRow)))
	d := &volDocker{swarm: webService(), invOut: invFor(3000)}
	d.swarm.nodes, d.swarm.noNodeID = 3, true
	out, _, _ := runStream(t, hub, d, streamBytes(3000), "--stop-source")
	if out.Items[0].State == "volume-applied" || len(d.swarm.scales) != 0 || len(d.runCalls) != 0 {
		t.Errorf("%+v scales=%v", out.Items, d.swarm.scales)
	}
}

func TestASwarmServiceProvenLocalStaysProvenAfterThisRunStoppedIt(t *testing.T) {
	s := webService()
	s.nodes = 3
	d := &volDocker{swarm: s}
	d.install(t)
	v := &volRunner{dockerPath: "docker", c: &cli{}, logf: t.Logf}
	tg := appVolTarget(swarmSvc)
	for _, replicas := range []int{2, 0} { // its second volume is looked at after the first one was copied
		s.replicas = replicas
		vs, err := ResolveVolume(context.Background(), tg, "", "docker", nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := v.requireLocalSwarm(context.Background(), vs); err != nil {
			t.Errorf("replicas=%d: %v", replicas, err)
		}
	}
}

const swarmTaskName = swarmSvc + ".1.k9x8c7v6b5n4m3l2k1j0h9g8f"

func webTask() *vctr {
	return &vctr{id: appCtrID, name: swarmTaskName, image: "ghcr.io/x/web:1", running: true, service: swarmSvc,
		mounts: []dockerMount{{Type: "volume", Name: "shop-web-data", Destination: "/var/www/data"}}}
}

// Swarm starts a new task the moment one is stopped, so a task container picked with --map must be stopped through its service too.
func TestResolveVolumeOfAMappedSwarmTaskIsTheService(t *testing.T) {
	d := &volDocker{swarm: webService(), ctrs: []*vctr{webTask()}}
	d.install(t)
	tg := appVolTarget("another-ref")
	for _, replicas := range []int{2, 0} { // at zero the task is gone, and its name still names the service
		d.swarm.replicas = replicas
		vs, err := ResolveVolume(context.Background(), tg, swarmTaskName, "docker", nil)
		if err != nil || vs.Swarm == nil || vs.Swarm.ServiceID != swarmSvcID || vs.VolumeName != "shop-web-data" {
			t.Fatalf("replicas=%d: %+v %v", replicas, vs, err)
		}
	}
	if len(d.ctrs) != 0 {
		t.Fatal("the fake kept the task of a stopped service")
	}
	for _, gone := range []string{"dokploy-postgres.1.k9x8c7v6b5n4m3l2k1j0h9g8f", "web.1", appCtrID} {
		if vs, err := ResolveVolume(context.Background(), tg, gone, "docker", nil); err == nil {
			t.Errorf("--map to %s resolved: %+v", gone, vs)
		}
	}
	// a worker node cannot read or scale the service: refused, never stopped as a plain container
	d.ctrs, d.swarm.replicas, d.swarm.name = []*vctr{webTask()}, 2, "elsewhere"
	if vs, err := ResolveVolume(context.Background(), tg, swarmTaskName, "docker", nil); err == nil {
		t.Fatalf("resolved without its service: %+v", vs)
	}
}

func TestVolumeRunCopiesAMappedSwarmTaskAfterItIsGone(t *testing.T) {
	swarmPoll = time.Millisecond
	for _, picked := range []string{swarmTaskName, appCtrID} {
		hub := streamHubWith(t, withPolicy(appRow)) // the item's own reference matches nothing here
		d := &volDocker{swarm: webService(), invOut: invFor(3000), ctrs: []*vctr{webTask()}}
		out, code, _ := runStream(t, hub, d, streamBytes(3000), "--stop-source", "--map", "volume:srv1:5f3a9c:data="+picked)
		if code != exitOK || out.Items[0].State != "volume-applied" {
			t.Errorf("--map %s: code=%d %+v", picked, code, out.Items)
		}
		if got := strings.Join(d.swarm.scales, " "); got != swarmSvcID+"=0" || len(d.stopCalls) != 0 || len(d.ctrs) != 0 {
			t.Errorf("--map %s: scales=%s stops=%v tasks=%d", picked, got, d.stopCalls, len(d.ctrs))
		}
	}
}
