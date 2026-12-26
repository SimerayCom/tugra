package migrate

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

// composeDocker answers the label lookups in front of volDocker (ps by label, docker info).
func composeDocker(t *testing.T, d *volDocker, daemon string, members map[string][]string) {
	t.Helper()
	d.install(t)
	next := runDocker
	runDocker = func(ctx context.Context, argv []string, env []string) ([]byte, string, error) {
		if len(argv) > 1 && argv[1] == "info" {
			return []byte(daemon + "\n"), "", nil
		}
		if i := slices.IndexFunc(argv, func(a string) bool { return strings.HasPrefix(a, "label=com.docker.compose.project=") }); i >= 0 {
			key := strings.TrimPrefix(argv[i], "label=com.docker.compose.project=") + "/" + strings.TrimPrefix(argv[i+2], "label=com.docker.compose.service=")
			return []byte(strings.Join(members[key], "\n")), "", nil
		}
		return next(ctx, argv, env)
	}
}

func composeTarget(daemon string) Target {
	tg := svcVolTarget("stack-3", "pgdata", "/var/lib/postgresql/data")
	tg.ComposeSource = &ComposeSource{Project: "shop", Service: "db", DaemonID: daemon}
	return tg
}

func TestResolveVolumeByComposeLabels(t *testing.T) {
	db := svcMember(appCtrID, "shop-db-1", "shop_pgdata", "/var/lib/postgresql/data")
	decoy := svcMember(dbCtrID, "stack-3", "other_pgdata", "/var/lib/postgresql/data") // a container that carries the ref as its name
	composeDocker(t, &volDocker{ctrs: []*vctr{decoy, db}}, "DAEMON-A", map[string][]string{"shop/db": {appCtrID}})

	vs, err := ResolveVolume(context.Background(), composeTarget("DAEMON-A"), "", "docker", nil)
	if err != nil {
		t.Fatal(err)
	}
	if vs.ContainerID != appCtrID || vs.VolumeName != "shop_pgdata" {
		t.Errorf("unexpected source %+v", vs)
	}
	if _, err := ResolveVolume(context.Background(), composeTarget("DAEMON-B"), "", "docker", nil); !errors.Is(err, ErrNotFound) {
		t.Errorf("a stack of another server must not resolve here: %v", err)
	}
}

func TestResolveVolumeByComposeLabelsRefusals(t *testing.T) {
	db := svcMember(appCtrID, "shop-db-1", "shop_pgdata", "/var/lib/postgresql/data")
	two := svcMember(dbCtrID, "shop-db-2", "shop_pgdata", "/var/lib/postgresql/data")
	composeDocker(t, &volDocker{ctrs: []*vctr{db, two}}, "D", map[string][]string{"shop/db": {appCtrID, dbCtrID}})
	if _, err := ResolveVolume(context.Background(), composeTarget("D"), "", "docker", nil); !errors.Is(err, ErrAmbiguous) {
		t.Errorf("two containers of one number: %v", err)
	}
	if vs, err := ResolveVolume(context.Background(), composeTarget("D"), "shop-db-2", "docker", nil); err != nil || vs.ContainerID != dbCtrID {
		t.Errorf("--map names one: %+v %v", vs, err)
	}
	gone := composeTarget("D")
	gone.ComposeSource.Service = "cache"
	if _, err := ResolveVolume(context.Background(), gone, "", "docker", nil); !errors.Is(err, ErrNotFound) {
		t.Errorf("no member: %v", err)
	}
	bad := composeTarget("D")
	bad.ComposeSource.Project = "shop --privileged"
	if _, err := ResolveVolume(context.Background(), bad, "", "docker", nil); err == nil {
		t.Error("an unsafe project name must be refused")
	}
}

func TestResolveVolumeByComposeLabelsScaled(t *testing.T) {
	db := svcMember(appCtrID, "shop-db-1", "shop_pgdata", "/var/lib/postgresql/data")
	two := svcMember(dbCtrID, "shop-db-2", "shop_pgdata", "/var/lib/postgresql/data")
	for name, rows := range map[string][]string{
		"replicas":                  {dbCtrID + "|False|2", appCtrID + "|False|1"},
		"a leftover of compose run": {dbCtrID + "|True|1", appCtrID + "|False|1"},
	} {
		composeDocker(t, &volDocker{ctrs: []*vctr{db, two}}, "D", map[string][]string{"shop/db": rows})
		if vs, err := ResolveVolume(context.Background(), composeTarget("D"), "", "docker", nil); err != nil || vs.ContainerID != appCtrID {
			t.Errorf("%s: %+v %v", name, vs, err)
		}
	}
	composeDocker(t, &volDocker{ctrs: []*vctr{db, two}}, "D", map[string][]string{"shop/db": {dbCtrID + "|True|1"}})
	if _, err := ResolveVolume(context.Background(), composeTarget("D"), "", "docker", nil); !errors.Is(err, ErrNotFound) {
		t.Errorf("only a leftover: %v", err)
	}
}

func TestTargetDecodesComposeSource(t *testing.T) {
	var tg Target
	if err := json.Unmarshal([]byte(`{"itemRef":"volume:env-1:stack-3:pgdata","kind":"volume","composeSource":{"project":"shop","service":"db","daemonId":"D"}}`), &tg); err != nil {
		t.Fatal(err)
	}
	if tg.ComposeSource == nil || *tg.ComposeSource != (ComposeSource{Project: "shop", Service: "db", DaemonID: "D"}) {
		t.Errorf("got %+v", tg.ComposeSource)
	}
	var old Target
	if err := json.Unmarshal([]byte(`{"itemRef":"volume:srv1:x:data","kind":"volume"}`), &old); err != nil || old.ComposeSource != nil {
		t.Errorf("a target without it: %+v %v", old.ComposeSource, err)
	}
}
