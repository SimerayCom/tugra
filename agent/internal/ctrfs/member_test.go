package ctrfs

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/SimerayCom/tugra/agent/internal/fsd"
)

var (
	memberID = strings.Repeat("ab", 32)
	agentID  = strings.Repeat("cd", 32)
)

type memberBox struct {
	id, name, image string
	labels          map[string]string
	gone            bool
	selfProject     string
	images          string // the project's images (docker ps)
}

func newMemberBox(name, project string) *memberBox {
	return &memberBox{id: memberID, name: "/" + name, image: "nginx", labels: map[string]string{composeProjectLabel: project}, images: "nginx\npostgres:16\n"}
}

func (b *memberBox) install(t *testing.T) *fakeDocker {
	t.Helper()
	orig := hostname
	hostname = func() (string, error) { return agentID[:12], nil }
	t.Cleanup(func() { hostname = orig })
	f := &fakeDocker{handler: func(c call) reply {
		switch {
		case c.args[0] == "ps":
			return reply{stdout: []byte(b.images)}
		case c.args[0] == "inspect" && c.args[len(c.args)-1] == agentID[:12]:
			return reply{stdout: []byte(b.selfProject + "\n")}
		case c.args[0] == "inspect":
			if b.gone {
				return reply{stderr: "Error response from daemon: No such container: x", err: exitErr{1}}
			}
			raw, _ := json.Marshal([]any{b.id, b.name, b.image, b.labels})
			return reply{stdout: raw}
		}
		return reply{}
	}}
	f.install(t)
	return f
}

func codeOf(err error) string {
	var te *fsd.Error
	if errors.As(err, &te) {
		return te.Code
	}
	return ""
}

func TestResolveMemberReturnsTheIDOfAContainerOfTheProject(t *testing.T) {
	for _, name := range []string{"shop-web-1", "shop_db", "tugra_app1-web-1"} {
		f := newMemberBox(name, "shop").install(t)
		id, err := ResolveMember(context.Background(), name, "shop")
		if err != nil || id != memberID {
			t.Fatalf("%s: %q %v", name, id, err)
		}
		if a := f.calls[0].args; a[0] != "inspect" || a[len(a)-1] != name {
			t.Fatalf("first call %v", a)
		}
		// and the driver takes that ID, never the name
		if _, _ = Stat(context.Background(), id, "/etc/hosts"); len(f.withArg(memberID+":/etc/hosts")) != 1 {
			t.Fatalf("stat did not act on the ID: %v", f.calls)
		}
	}
}

func TestResolveMemberRefusesOtherContainers(t *testing.T) {
	cases := map[string]func(b *memberBox){
		"another project":      func(b *memberBox) { b.labels[composeProjectLabel] = "shop-admin" },
		"a prefix of it":       func(b *memberBox) { b.labels[composeProjectLabel] = "sho" },
		"no label":             func(b *memberBox) { b.labels = map[string]string{} },
		"null labels":          func(b *memberBox) { b.labels = nil },
		"reached by ID":        func(b *memberBox) { b.name = "/another-name" },
		"helper":               func(b *memberBox) { b.labels["tugra.role"] = "compose-helper" },
		"volume stream helper": func(b *memberBox) { b.labels["tugra.vx"] = "1" },
		"object backup helper": func(b *memberBox) { b.labels["tugra.objbk"] = "x" },
		"object move helper":   func(b *memberBox) { b.labels["tugra.objmig"] = "x" },
		"updater helper":       func(b *memberBox) { b.labels["io.tugra.refresh"] = "1" },
		"proxy labels":         func(b *memberBox) { b.labels["tugra.proxy.version"] = "3" },
		"hub image":            func(b *memberBox) { b.image = "ghcr.io/simeraycom/tugra-hub:1.0" },
		"agent image":          func(b *memberBox) { b.image = "mirror.local/simeraycom/tugra-agent:1.0" },
		"the agent itself":     func(b *memberBox) { b.id = agentID },
		"the agent's project":  func(b *memberBox) { b.selfProject = "shop" },
		"the hub's database in a renamed stack": func(b *memberBox) {
			b.image, b.images = "postgres:16-alpine", "postgres:16-alpine\nghcr.io/simeraycom/tugra-hub:1.0\n"
		},
	}
	for label, mut := range cases {
		b := newMemberBox("shop-web-1", "shop")
		mut(b)
		b.install(t)
		id, err := ResolveMember(context.Background(), "shop-web-1", "shop")
		if id != "" || codeOf(err) != fsd.CodeDenied || err.Error() != notMember().Error() {
			t.Errorf("%s: id=%q err=%v", label, id, err)
		}
	}
}

func TestResolveMemberRefusesInfrastructureByNameAndProject(t *testing.T) {
	for _, c := range [][2]string{
		{"tugra-hub-api-1", "tugra"}, {"tugra-postgres-1", "tugra"}, {"tugra-redis-1", "tugra"}, {"tugra-updater", "shop"}, {"tugra-agent", "shop"},
		{"tugra-proxy", "shop"}, {"tugra-swarm-proxy", "shop"}, {"tugra-cfd", "shop"}, {"tugra-patch", "shop"}, {"tugra-host-shell-12", "shop"},
		{"tugra-vx-ab12", "shop"}, {"tugra-netdev", "shop"}, {"tugra-updater-refresh-1", "shop"}, {"tugra_db_cjld2cjxh0000qzrmn831i7rn", "shop"},
	} {
		f := newMemberBox(c[0], c[1]).install(t)
		if _, err := ResolveMember(context.Background(), c[0], c[1]); codeOf(err) != fsd.CodeDenied {
			t.Errorf("%v: %v", c, err)
		}
		if len(f.calls) != 0 {
			t.Errorf("%v: docker ran %v", c, f.calls)
		}
	}
}

func TestResolveMemberRejectsBadInputAndAGoneContainer(t *testing.T) {
	for _, c := range [][2]string{
		{"", "shop"}, {"-it", "shop"}, {"--format", "shop"}, {"a b", "shop"}, {"a/b", "shop"}, {"web__rollout", "shop"}, {"web__prev", "shop"},
		{"web", ""}, {"web", "-p"}, {"web", "Shop"}, {"web", "a=b"},
	} {
		f := newMemberBox("web", "shop").install(t)
		if _, err := ResolveMember(context.Background(), c[0], c[1]); codeOf(err) != fsd.CodeBadRequest {
			t.Errorf("%q: %v", c, err)
		}
		if len(f.calls) != 0 {
			t.Errorf("%q: docker ran %v", c, f.calls)
		}
	}
	b := newMemberBox("web", "shop")
	b.gone = true
	b.install(t)
	if _, err := ResolveMember(context.Background(), "web", "shop"); codeOf(err) != fsd.CodeNotRunning {
		t.Fatalf("gone: %v", err)
	}
}

func TestDriverStillRefusesShortIDsAndForeignNames(t *testing.T) {
	for _, n := range []string{memberID[:12], "shop-web-1", "-x"} {
		if validTarget(n) == nil {
			t.Errorf("accepted %q", n)
		}
	}
	if ValidateName(memberID) == nil {
		t.Error("a request without a compose project must not name an ID")
	}
}
