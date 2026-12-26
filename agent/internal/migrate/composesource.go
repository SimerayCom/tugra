package migrate

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// ComposeSource is a container named by its compose labels: the project, the service and, when the hub knows it, the id of the
// Docker daemon the project runs on (two servers can run a project of the same name).
type ComposeSource struct {
	Project  string `json:"project"`
	Service  string `json:"service"`
	DaemonID string `json:"daemonId"`
}

const composeMemberFormat = `{{.ID}}|{{.Label "com.docker.compose.oneoff"}}|{{.Label "com.docker.compose.container-number"}}`

var composeNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

// resolveComposeMember finds the container of a compose service. No match, or another daemon, is ErrNotFound (the stack lives on another
// server). The leftovers of `docker compose run` are not the service. A scaled service answers with its first container (its replicas mount
// the same named volumes, and VerifyQuiescent refuses while any of them runs); two containers of one number are ErrAmbiguous (fail closed:
// the operator then names one with --map).
func resolveComposeMember(ctx context.Context, src *ComposeSource, dockerPath string, env []string) (string, error) {
	if !composeNameRe.MatchString(src.Project) || !composeNameRe.MatchString(src.Service) {
		return "", fmt.Errorf("compose project or service has an unsafe charset")
	}
	cctx, cancel := context.WithTimeout(ctx, dockerCallTimeout)
	defer cancel()
	if src.DaemonID != "" {
		out, stderr, err := runDocker(cctx, []string{dockerPath, "info", "--format", "{{.ID}}"}, env)
		if err != nil {
			return "", fmt.Errorf("docker info failed: %v (%s)", err, firstLine(stderr))
		}
		if strings.TrimSpace(string(out)) != src.DaemonID {
			return "", ErrNotFound
		}
	}
	out, stderr, err := runDocker(cctx, []string{dockerPath, "ps", "-a", "--no-trunc", "--filter", "label=com.docker.compose.project=" + src.Project,
		"--filter", "label=com.docker.compose.service=" + src.Service, "--format", composeMemberFormat}, env)
	if err != nil {
		return "", fmt.Errorf("docker ps failed: %v (%s)", err, firstLine(stderr))
	}
	id, first, same := "", 0, false
	for _, line := range strings.Fields(string(out)) {
		f := strings.SplitN(line, "|", 3)
		if !hex64Re.MatchString(f[0]) {
			return "", fmt.Errorf("docker ps returned no container id")
		}
		if len(f) > 1 && strings.EqualFold(f[1], "true") {
			continue
		}
		n := 1
		if len(f) > 2 {
			if v, err := strconv.Atoi(f[2]); err == nil && v > 0 {
				n = v
			}
		}
		if id == "" || n < first {
			id, first, same = f[0], n, false
		} else if n == first {
			same = true
		}
	}
	if id == "" {
		return "", ErrNotFound
	}
	if same {
		return "", ErrAmbiguous
	}
	return id, nil
}
