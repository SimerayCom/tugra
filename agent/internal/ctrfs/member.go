package ctrfs

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"regexp"
	"strings"

	"github.com/SimerayCom/tugra/agent/internal/fsd"
)

// A compose stack adopted in place, or a service with its own container_name, does not carry the tugra_ name. For those
// the hub signs the compose project the container must belong to, and membership is decided by Docker's own label.

const (
	composeProjectLabel = "com.docker.compose.project"
	maxInspectOutput    = 1 << 20 // labels can be large; a cut answer does not parse and is refused
)

var (
	memberRe      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
	projectRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,127}$`)
	containerIDRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	selfIDRe      = regexp.MustCompile(`^[0-9a-f]{12,64}$`)
	// Tugra's proxies, agent, updater, tunnel, managed databases and helper containers, by name.
	infraNameRe = regexp.MustCompile(`^(tugra-(agent|proxy|swarm-proxy|updater|cfd)|tugra[_-](db|vx|pat|patch|reboot|mig|migrate|migrator|objmig|restore|backup|wal|verify|fsd|part|updater-refresh|swarm-dns|gpuprobe|host-shell|netdev))([_.-]|$)`)
	// The labels its helper containers carry.
	infraLabels = []string{"tugra.role", "tugra.vx", "tugra.objbk", "tugra.objmig", "io.tugra.refresh"}
)

// hubProject is the compose project of Tugra's own install (deploy/docker-compose.yml `name:`).
const hubProject = "tugra"

// hostname is this agent's short container id when it runs in a container. Package var for tests.
var hostname = os.Hostname

func notMember() error { return typed(fsd.CodeDenied, "this container is not available to this app") }

// tugraImage: the first-party images (or a mirror of them).
func tugraImage(image string) bool {
	return strings.Contains(strings.ToLower(image), "simeraycom/tugra")
}

// ResolveMember proves that the container called name belongs to the compose project and is not part of Tugra itself,
// and returns its ID. Callers act on the ID, so a name taken over after this check cannot redirect the operation.
func ResolveMember(ctx context.Context, name, project string) (string, error) {
	if !memberRe.MatchString(name) {
		return "", bad("invalid container name")
	}
	if transient(name) {
		return "", bad("transient container")
	}
	if !projectRe.MatchString(project) {
		return "", bad("invalid compose project")
	}
	if project == hubProject || infraNameRe.MatchString(name) {
		return "", notMember()
	}
	out, err := dockerOut(ctx, "inspect", "--type", "container", "--format", "[{{json .Id}},{{json .Name}},{{json .Config.Image}},{{json .Config.Labels}}]", name)
	if err != nil {
		return "", err
	}
	var id, actual, image string
	var labels map[string]string
	row := []any{&id, &actual, &image, &labels}
	if json.Unmarshal([]byte(out), &row) != nil || !containerIDRe.MatchString(id) {
		return "", typed(fsd.CodeFailed, "could not inspect the container")
	}
	// inspect also answers to an ID or an ID prefix: only the exact name counts.
	if actual != "/"+name || labels[composeProjectLabel] != project || tugraImage(image) {
		return "", notMember()
	}
	if own := os.Getenv("TUGRA_AGENT_IMAGE"); own != "" && image == own {
		return "", notMember()
	}
	for k := range labels {
		if strings.HasPrefix(k, "tugra.proxy.") {
			return "", notMember()
		}
	}
	for _, k := range infraLabels {
		if _, ok := labels[k]; ok {
			return "", notMember()
		}
	}
	if self, herr := hostname(); herr == nil && selfIDRe.MatchString(self) {
		if strings.HasPrefix(id, self) {
			return "", notMember()
		}
		// The project this agent itself runs in (the hub's stack under another name). An agent outside Docker has none.
		own, ierr := dockerOut(ctx, "inspect", "--type", "container", "--format", `{{index .Config.Labels "`+composeProjectLabel+`"}}`, self)
		if ierr == nil && strings.TrimSpace(own) == project {
			return "", notMember()
		}
	}
	// A project that holds Tugra's hub, web or updater is Tugra's install, its database and cache included.
	images, err := dockerOut(ctx, "ps", "-a", "--filter", "label="+composeProjectLabel+"="+project, "--format", "{{.Image}}")
	if err != nil {
		return "", err
	}
	for _, img := range strings.Fields(images) {
		if tugraImage(img) && !strings.Contains(img, "simeraycom/tugra-agent") {
			return "", notMember()
		}
	}
	return id, nil
}

// dockerOut runs a read-only docker command and returns its stdout.
func dockerOut(ctx context.Context, args ...string) (string, error) {
	pr, err := start(ctx, nil, args...)
	if err != nil {
		return "", typed(fsd.CodeFailed, "could not run docker")
	}
	out := capBuffer{max: maxInspectOutput}
	_, _ = io.Copy(&out, pr.Stdout)
	if werr := pr.Wait(); werr != nil {
		if ctx.Err() != nil {
			return "", typed(fsd.CodeFailed, "file operation timed out")
		}
		if strings.Contains(strings.ToLower(pr.Stderr()), "no such object") {
			return "", typed(fsd.CodeNotRunning, "the container is not available")
		}
		return "", mapDocker(pr.Stderr(), werr)
	}
	return out.String(), nil
}
