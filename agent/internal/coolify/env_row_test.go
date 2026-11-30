package coolify

import (
	"strings"
	"testing"
)

// Coolify clones an app's variables WITH their uuid, so one uuid can name rows of several apps. These tests pin the rule the fix rests on:
// a value is named by its row id AND its owner, the agent answers that exact row only, and a key that is not unique answers nobody.

func envHost(t *testing.T) *fakeHost {
	h := newFakeHost(testAppKey())
	// two apps (12 and 13) whose variables share one uuid, as a clone leaves them; the rows themselves have their own ids
	h.put("environment_variables", "41-application-12", "value", sp(string(laravelEncryptCBC(t, testKey, phpSerialize("postgres://own-db/a")))))
	h.put("environment_variables", "42-application-13", "value", sp(string(laravelEncryptCBC(t, testKey, phpSerialize("postgres://other-db/b")))))
	h.put("environment_variables", "43-service-5", "value", sp(string(laravelEncryptCBC(t, testKey, phpSerialize("svc-value")))))
	h.put("shared_environment_variables", "7-team-1", "value", sp(string(laravelEncryptCBC(t, testKey, []byte("team-value")))))
	h.put("shared_environment_variables", "8-environment-10", "value", sp(string(laravelEncryptCBC(t, testKey, []byte("env-value")))))
	return h
}

func TestEnvRowRefAnswersOnlyTheRowItNames(t *testing.T) {
	host := envHost(t)
	h := newHarness(t, host)
	res := h.send(h.frame([]string{"env"}, []string{"env_row:41-application-12"}, nil))
	plain, codes := h.openRecords(res)
	if plain["env_row:41-application-12|value"] != "postgres://own-db/a" {
		t.Fatalf("plain = %v codes = %v", plain, codes)
	}
	if len(plain) != 1 || len(codes) != 0 {
		t.Fatalf("only the named row may be answered: plain %v codes %v", plain, codes)
	}
	sql := strings.Join(host.psqlSQL, "")
	for _, need := range []string{"t.id::text", "t.resourceable_type", "t.resourceable_id::text", "from environment_variables t"} {
		if !strings.Contains(sql, need) {
			t.Errorf("the query must check the row id and its owner (%q missing): %s", need, sql)
		}
	}
	if strings.Contains(sql, "t.uuid") {
		t.Errorf("a row ref is never looked up by uuid: %s", sql)
	}
}

func TestEnvRowRefOfAnotherOwnerIsNotAnswered(t *testing.T) {
	host := envHost(t)
	h := newHarness(t, host)
	// row 41 belongs to application 12: the same id under another owner, or another kind of owner, finds nothing
	refs := []string{"env_row:41-application-13", "env_row:41-service-12", "env_row:99-application-12"}
	res := h.send(h.frame([]string{"env"}, refs, nil))
	plain, codes := h.openRecords(res)
	if len(plain) != 0 {
		t.Fatalf("a row of another owner was handed over: %v", plain)
	}
	for _, r := range refs {
		if codes[r+"|*"] != "column_missing" {
			t.Errorf("%s must be reported as not found: %v", r, codes)
		}
	}
}

func TestTwoOwnersSharingAUuidEachGetTheirOwnValue(t *testing.T) {
	host := envHost(t)
	h := newHarness(t, host)
	res := h.send(h.frame([]string{"env"}, []string{"env_row:41-application-12", "env_row:42-application-13", "env_row:43-service-5"}, nil))
	plain, codes := h.openRecords(res)
	want := map[string]string{
		"env_row:41-application-12|value": "postgres://own-db/a",
		"env_row:42-application-13|value": "postgres://other-db/b",
		"env_row:43-service-5|value":      "svc-value",
	}
	for k, v := range want {
		if plain[k] != v {
			t.Errorf("%s = %q, want %q", k, plain[k], v)
		}
	}
	if len(plain) != len(want) || len(codes) != 0 {
		t.Fatalf("plain %v codes %v", plain, codes)
	}
}

func TestSharedEnvRowRefNamesTheRowAndItsScope(t *testing.T) {
	host := envHost(t)
	h := newHarness(t, host)
	refs := []string{"shared_env_row:7-team-1", "shared_env_row:8-environment-10", "shared_env_row:7-team-2", "shared_env_row:7-project-1"}
	res := h.send(h.frame([]string{"shared_env"}, refs, nil))
	plain, codes := h.openRecords(res)
	if plain["shared_env_row:7-team-1|value"] != "team-value" || plain["shared_env_row:8-environment-10|value"] != "env-value" || len(plain) != 2 {
		t.Fatalf("plain = %v", plain)
	}
	// the same row id under another team or another scope type is not this row
	if codes["shared_env_row:7-team-2|*"] != "column_missing" || codes["shared_env_row:7-project-1|*"] != "column_missing" {
		t.Fatalf("codes = %v", codes)
	}
	sql := strings.Join(host.psqlSQL, "")
	for _, need := range []string{"t.type", "t.team_id", "t.project_id", "t.environment_id", "from shared_environment_variables t"} {
		if !strings.Contains(sql, need) {
			t.Errorf("the query must check the scope (%q missing): %s", need, sql)
		}
	}
}

func TestAUuidThatIsNotUniqueAnswersNoValueAtAll(t *testing.T) {
	host := newFakeHost(testAppKey())
	host.put("environment_variables", "clone-uuid", "value", sp(string(laravelEncryptCBC(t, testKey, phpSerialize("someone-elses")))))
	host.put("shared_environment_variables", "shared-uuid", "value", sp(string(laravelEncryptCBC(t, testKey, []byte("shared")))))
	host.repeat = map[string]int{"environment_variables/clone-uuid": 2, "shared_environment_variables/shared-uuid": 3}
	h := newHarness(t, host)
	// the old uuid ref still works for a unique uuid, but two rows under one uuid are never guessed between: the ref answers a fixed code
	res := h.send(h.frame([]string{"env", "shared_env"}, []string{"env:clone-uuid", "shared_env:shared-uuid"}, nil))
	plain, codes := h.openRecords(res)
	if len(plain) != 0 {
		t.Fatalf("a value was handed over for a key that is not unique: %v", plain)
	}
	if codes["env:clone-uuid|value"] != "duplicate_ref" || codes["shared_env:shared-uuid|value"] != "duplicate_ref" {
		t.Fatalf("codes = %v", codes)
	}
	last := res[len(res)-1]
	if !last.OK || !last.Final {
		t.Fatalf("the run still finishes: %+v", last)
	}
	for _, a := range host.argvs {
		if a[1] == "run" {
			t.Fatal("nothing to decrypt: no helper must start")
		}
	}
}

func TestRowRefShapeIsChecked(t *testing.T) {
	good := []string{"env_row:41-application-12", "env_row:1-standalonepostgresql-300", "shared_env_row:7-team-1"}
	for _, r := range good {
		if _, _, ok := SplitRef(r); !ok {
			t.Errorf("%s must be a valid ref", r)
		}
	}
	bad := []string{
		"env_row:41", "env_row:41-application", "env_row:x-application-12", "env_row:41-Application-12", "env_row:41-application-12-3",
		"env_row:41-application-", "env_row:-application-12", "env_row:41--12", "env_row:41-app_lication-12", "shared_env_row:7-team", "env_row:41-application-1x",
	}
	for _, r := range bad {
		if _, _, ok := SplitRef(r); ok {
			t.Errorf("%s must be refused", r)
		}
	}
	// a request that carries a malformed row ref is refused whole, before anything runs
	host := envHost(t)
	h := newHarness(t, host)
	res := h.send(h.frame([]string{"env"}, []string{"env_row:41-application-12", "env_row:41"}, nil))
	if len(res) != 1 || res[0].OK || res[0].Code != RefusedBadRequest {
		t.Fatalf("res = %+v", res)
	}
	if len(host.argvs) != 0 {
		t.Fatalf("nothing may run: %v", host.argvs)
	}
}

func TestRowRefKindsNeedTheirConsentClass(t *testing.T) {
	host := envHost(t)
	h := newHarness(t, host)
	// an env_row ref under a consent that covers only shared variables is refused whole
	res := h.send(h.frame([]string{"shared_env"}, []string{"env_row:41-application-12"}, nil))
	if len(res) != 1 || res[0].OK || res[0].Code != RefusedBadRequest {
		t.Fatalf("res = %+v", res)
	}
}

func TestBuildQueryByRowKeepsIdsAsLiterals(t *testing.T) {
	tb := kindTables["env_row"][0]
	sql, fields, err := BuildQuery(tb, []string{"41-application-12", "42-service-5"}, map[string]bool{ClassEnv: true})
	if err != nil || len(fields) != 1 {
		t.Fatalf("err %v fields %v", err, fields)
	}
	if !strings.Contains(sql, "in ('41-application-12','42-service-5')") {
		t.Errorf("sql = %s", sql)
	}
	if _, _, err := BuildQuery(tb, []string{"41-application-12'; drop table x;--"}, map[string]bool{ClassEnv: true}); err == nil {
		t.Error("an id outside the charset must not reach SQL")
	}
}
