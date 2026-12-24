package drains

import (
	"reflect"
	"testing"
)

// A compose service with a container_name of its own is listed under its app's log name, by the compose labels.
func TestParsePsNamesOwnNamedComposeContainers(t *testing.T) {
	const app = "tugra_cmabcdefghijklmnopqrstuv"
	out := "a1\tmy-app\t\"" + app + "\"\t\"web\"\n" +
		"a2\t" + app + "-db-1\t\"" + app + "\"\t\"db\"\n" +
		"a3\tshop-web-1\t\"shop\"\t\"web\"\n" + // not an app's project
		"a4\tplain\t\"\"\t\"\"\n" +
		"a5\tevil\t\"x\\nzz\\ttugra_victim\"\t\"web\"\n" + // a hostile label stays one escaped column
		"a6\ttugra_app2\t\"" + app + "\"\t\"web\"\n" // a tugra_ name keeps its own name whatever its labels say
	want := []psEntry{{ID: "a1", Name: app + "-web-1"}, {ID: "a2", Name: app + "-db-1"}, {ID: "a6", Name: "tugra_app2"}}
	if got := parsePs(out); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

func TestParseAdoptedPsReadsQuotedLabels(t *testing.T) {
	got := parseAdoptedPs("c1\tcache\t\"shop\"\t\"cache\"\n", map[string]string{"shop": "tugra_s"})
	if !reflect.DeepEqual(got, []psEntry{{ID: "c1", Name: "tugra_s-cache"}}) {
		t.Fatalf("got %+v", got)
	}
}
