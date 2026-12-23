package migrate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"
	"time"
)

// Dokploy runs each app and database as a Docker Swarm service named by its appName (the sourceRef). The containers are tasks named
// `<service>.<slot>.<task id>`, so no container carries the bare name: a database resolves through the service label, a volume
// through the service itself. Both are only tried when no container is named by the source reference.

const swarmServiceLabel = "com.docker.swarm.service.name"

var swarmIDRe = regexp.MustCompile(`^[a-z0-9]{10,64}$`)

// swarmTaskNameRe is the container name of a task, `<service>.<slot>.<task id>`.
var swarmTaskNameRe = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9_-]{0,62})\.[0-9]{1,6}\.[a-z0-9]{10,64}$`)

// resolveSwarmTask returns the running task container of the service `ref`. Swarm keeps the exited containers of earlier tasks, so only
// running ones count: none running is ErrNotRunning when old tasks exist, several (replicas) is ErrAmbiguous.
func resolveSwarmTask(ctx context.Context, ref, dockerPath string, env []string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, dockerCallTimeout)
	defer cancel()
	out, stderr, err := runDocker(cctx, []string{dockerPath, "ps", "-a", "--no-trunc", "--filter", "label=" + swarmServiceLabel + "=" + ref,
		"--format", "{{.ID}}\t{{.State}}\t{{.Label \"" + swarmServiceLabel + "\"}}"}, env)
	if err != nil {
		return "", fmt.Errorf("docker ps failed: %v (%s)", err, firstLine(stderr))
	}
	var running []string
	seen := false
	for _, line := range strings.Split(string(out), "\n") {
		f := strings.Split(strings.TrimRight(line, "\r"), "\t")
		if len(f) != 3 || !hex64Re.MatchString(f[0]) || f[2] != ref {
			continue
		}
		seen = true
		if f[1] == "running" {
			running = append(running, f[0])
		}
	}
	switch {
	case len(running) == 1:
		return running[0], nil
	case len(running) > 1:
		return "", ErrAmbiguous
	case seen:
		return "", ErrNotRunning
	default:
		return "", ErrNotFound
	}
}

// swarmService is the slice of `docker service inspect` the volume arm needs.
type swarmService struct {
	ID        string `json:"ID"`
	CreatedAt string `json:"CreatedAt"`
	UpdatedAt string `json:"UpdatedAt"`
	Spec      struct {
		Name string `json:"Name"`
		Mode struct {
			Replicated *struct {
				Replicas *uint64 `json:"Replicas"`
			} `json:"Replicated"`
		} `json:"Mode"`
		TaskTemplate struct {
			ContainerSpec struct {
				Image  string `json:"Image"`
				Mounts []struct {
					Type   string `json:"Type"`
					Source string `json:"Source"`
					Target string `json:"Target"`
				} `json:"Mounts"`
			} `json:"ContainerSpec"`
		} `json:"TaskTemplate"`
	} `json:"Spec"`
}

// inspectSwarmService reads one service by its exact name. A host that is not a Swarm manager, or has no such service, is ErrNotFound.
func inspectSwarmService(ctx context.Context, ref, dockerPath string, env []string) (*swarmService, error) {
	cctx, cancel := context.WithTimeout(ctx, dockerCallTimeout)
	defer cancel()
	out, _, err := runDocker(cctx, []string{dockerPath, "service", "inspect", "--format", "{{json .}}", "--", ref}, env)
	if err != nil {
		if cctx.Err() != nil {
			return nil, fmt.Errorf("docker service inspect failed: %v", cctx.Err())
		}
		return nil, ErrNotFound
	}
	var s swarmService
	if len(out) > 4<<20 || json.Unmarshal(trimJSON(out), &s) != nil {
		return nil, fmt.Errorf("docker service inspect output could not be parsed")
	}
	if s.Spec.Name != ref || !swarmIDRe.MatchString(s.ID) {
		return nil, ErrNotFound // docker also resolves an id prefix: only the exact name counts
	}
	return &s, nil
}

// swarmRef is set on a volSource that is a Swarm service: it is stopped by scaling, because Swarm replaces a stopped task at once.
type swarmRef struct {
	ServiceID string
	Replicas  uint64 // the wanted count when it was inspected; restored when the copy does not complete
}

// resolveSwarmVolume builds the volSource from the SERVICE: once it is scaled to zero Swarm removes the task containers, so the service is
// the only thing left that says which volume it mounts.
func resolveSwarmVolume(ctx context.Context, tg Target, ref, dockerPath string, env []string) (*volSource, error) {
	s, err := inspectSwarmService(ctx, ref, dockerPath, env)
	if err != nil {
		return nil, err
	}
	if s.Spec.Mode.Replicated == nil || s.Spec.Mode.Replicated.Replicas == nil {
		return nil, ErrBadMount // a global or job service has no single writer to stop
	}
	mounts := make([]dockerMount, 0, len(s.Spec.TaskTemplate.ContainerSpec.Mounts))
	for _, m := range s.Spec.TaskTemplate.ContainerSpec.Mounts {
		dm := dockerMount{Type: m.Type, Destination: m.Target}
		if m.Type == "bind" {
			dm.Source = m.Source
		} else {
			dm.Name = m.Source
		}
		mounts = append(mounts, dm)
	}
	match := matchMount(mounts, tg)
	if match == nil {
		return nil, ErrNotFound
	}
	image, digest, _ := strings.Cut(s.Spec.TaskTemplate.ContainerSpec.Image, "@") // Swarm pins `<tag>@sha256:…`; the hub compares the tag
	replicas := *s.Spec.Mode.Replicated.Replicas
	sum := sha256.Sum256([]byte("swarm-service:" + s.ID))
	vs := &volSource{
		ContainerID: hex.EncodeToString(sum[:]), // a stable identity in the shape of a container id; never passed to docker as one
		Name:        s.Spec.Name,
		Image:       image,
		ImageID:     nonEmpty(digest, "unknown"),
		Destination: path.Clean(match.Destination),
		Swarm:       &swarmRef{ServiceID: s.ID, Replicas: replicas},
		// UpdatedAt moves with every change of the service, a scale included: a source that was started again in between is a new state.
		State: srcState{Running: replicas > 0, ExitCode: -1, StartedAt: nonEmpty(s.CreatedAt, "unknown"), FinishedAt: nonEmpty(s.UpdatedAt, "unknown")},
	}
	return vs, vs.setMount(match)
}

// ErrElsewhere is a Swarm service whose data is not proven to be on this node. Docker creates a missing named volume when a helper mounts it,
// so without this check the copy would be an empty (or an old, left-behind) volume reported as complete.
var ErrElsewhere = errors.New("the Swarm service does not run on this node")

// ErrScaleUpFirst is a stopped service in a cluster of several nodes: with no task left, nothing says which node holds its data.
var ErrScaleUpFirst = errors.New("the Swarm service is scaled to zero in a cluster of several nodes")

// requireLocalSwarm proves that the volume of a Swarm service is on this node, before anything is stopped or mounted. In a cluster of several
// nodes the proof is that every wanted task runs here, so a stopped service has none; one proven earlier in this run stays proven, because
// the run itself scales it to zero.
func (v *volRunner) requireLocalSwarm(ctx context.Context, s *volSource) error {
	if s.Swarm == nil {
		return nil
	}
	cctx, cancel := context.WithTimeout(ctx, dockerCallTimeout)
	defer cancel()
	node, proven := v.localSwarm[s.Swarm.ServiceID]
	if !proven {
		nodes, stderr, err := runDocker(cctx, []string{v.dockerPath, "node", "ls", "-q"}, v.dockerEnv)
		if err != nil {
			return fmt.Errorf("docker node ls failed: %v (%s)", err, firstLine(stderr))
		}
		if len(strings.Fields(string(nodes))) != 1 {
			tasks, stderr, err := runDocker(cctx, []string{v.dockerPath, "ps", "-q", "--no-trunc", "--filter", "label=" + swarmServiceLabel + "=" + s.Name}, v.dockerEnv)
			if err != nil {
				return fmt.Errorf("docker ps failed: %v (%s)", err, firstLine(stderr))
			}
			if s.Swarm.Replicas == 0 {
				return ErrScaleUpFirst
			}
			if uint64(len(strings.Fields(string(tasks)))) != s.Swarm.Replicas {
				return ErrElsewhere
			}
			// read before anything is stopped: startSwarmService needs it to bring the service back to its data
			id, stderr, err := runDocker(cctx, []string{v.dockerPath, "info", "--format", "{{.Swarm.NodeID}}"}, v.dockerEnv)
			if err != nil {
				return fmt.Errorf("docker info failed: %v (%s)", err, firstLine(stderr))
			}
			if node = strings.TrimSpace(string(id)); !swarmIDRe.MatchString(node) {
				return errors.New("docker info does not name this Swarm node")
			}
		}
	}
	if s.MountType == "volume" {
		if _, _, err := runDocker(cctx, []string{v.dockerPath, "volume", "inspect", "--format", "{{.Name}}", "--", s.VolumeName}, v.dockerEnv); err != nil {
			if cctx.Err() != nil {
				return fmt.Errorf("docker volume inspect failed: %v", cctx.Err())
			}
			return ErrNotFound // never created here: there is nothing to copy, and mounting it would create it
		}
	}
	if v.localSwarm == nil {
		v.localSwarm = map[string]string{}
	}
	v.localSwarm[s.Swarm.ServiceID] = node
	return nil
}

// resolveSource is ResolveVolume for this run: once a source turned out to be a Swarm service it is looked up as that service, because the
// task container a --map names is gone after the run itself scaled the service to zero.
func (v *volRunner) resolveSource(ctx context.Context, tg Target) (*volSource, error) {
	if service := v.swarmOf[tg.ItemRef]; service != "" {
		return resolveSwarmVolume(ctx, tg, service, v.dockerPath, v.dockerEnv)
	}
	src, err := ResolveVolume(ctx, tg, v.overrides[tg.ItemRef], v.dockerPath, v.dockerEnv)
	if err == nil && src.Swarm != nil {
		if v.swarmOf == nil {
			v.swarmOf = map[string]string{}
		}
		v.swarmOf[tg.ItemRef] = src.Name
	}
	return src, err
}

// scaleService sets the replica count of the service and, for zero, waits until its last task container is gone.
func (v *volRunner) scaleService(ctx context.Context, s *volSource, replicas uint64) error {
	if _, stderr, err := runDocker(ctx, []string{v.dockerPath, "service", "scale", "--detach", fmt.Sprintf("%s=%d", s.Swarm.ServiceID, replicas)}, v.dockerEnv); err != nil {
		return fmt.Errorf("%v (%s)", err, firstLine(stderr))
	}
	for replicas == 0 {
		out, stderr, err := runDocker(ctx, []string{v.dockerPath, "ps", "-q", "--no-trunc", "--filter", "label=" + swarmServiceLabel + "=" + s.Name}, v.dockerEnv)
		if err != nil {
			return fmt.Errorf("%v (%s)", err, firstLine(stderr))
		}
		if strings.TrimSpace(string(out)) == "" {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(swarmPoll):
		}
	}
	return nil
}

// startSwarmService gives a service this run stopped its replicas back. In a cluster of several nodes Swarm may place the new task on another
// node, where Docker creates the named volume again, empty: the service is therefore pinned to this node, which holds its data. One that
// still wants tasks was not stopped, and is not touched beyond its count (a new constraint would restart them).
func (v *volRunner) startSwarmService(ctx context.Context, s *volSource) error {
	node := v.localSwarm[s.Swarm.ServiceID]
	if node == "" || s.Swarm.Replicas == 0 {
		return v.scaleService(ctx, s, s.Swarm.Replicas)
	}
	now, err := inspectSwarmService(ctx, s.Name, v.dockerPath, v.dockerEnv)
	if err != nil {
		return err
	}
	if r := now.Spec.Mode.Replicated; r != nil && r.Replicas != nil && *r.Replicas > 0 {
		return v.scaleService(ctx, s, s.Swarm.Replicas)
	}
	if _, stderr, err := runDocker(ctx, []string{v.dockerPath, "service", "update", "--detach", "--constraint-add", "node.id==" + node,
		fmt.Sprintf("--replicas=%d", s.Swarm.Replicas), s.Swarm.ServiceID}, v.dockerEnv); err != nil {
		return fmt.Errorf("%v (%s)", err, firstLine(stderr))
	}
	v.logf("%s is pinned to this node (node.id==%s), because its data is here", shortName(s.Name), node)
	return nil
}

// swarmPoll is how often scaleService looks for the last task container. A var so tests do not wait.
var swarmPoll = time.Second
