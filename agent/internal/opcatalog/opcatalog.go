// Package opcatalog is the agent's closed catalog of operations (protocol v3, "op" frames). The hub names an operation and its arguments;
// the script that runs is built HERE, from validated arguments, so a hub (or anyone holding its key) can ask only for what the catalog
// knows. An unknown operation or an argument outside its rule is refused before anything runs.
//
// Each operation's script is byte-for-byte the one the hub's own builder makes for the same arguments (the golden cases in
// packages/shared/fixtures/op-<name>.json are checked by both test suites), so moving a call from a signed script to an op changes nothing
// on the server.
package opcatalog

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
)

// Ops lists the operations this agent knows (advertised as op:<name> features).
var Ops = []string{"cleanup.prune"}

// Build returns the shell script of `op` for its arguments (a JSON object of strings, exactly as signed), or an error.
func Build(op, argsJSON string) (string, error) {
	var args map[string]string
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("op %s: arguments are not a JSON object of strings", op)
	}
	switch op {
	case "cleanup.prune":
		return cleanupPrune(args)
	}
	return "", fmt.Errorf("unknown op %q", op)
}

// only accepts exactly the named keys.
func only(args map[string]string, keys ...string) error {
	allowed := map[string]bool{}
	for _, k := range keys {
		allowed[k] = true
	}
	var extra []string
	for k := range args {
		if !allowed[k] {
			extra = append(extra, k)
		}
	}
	sort.Strings(extra)
	if len(extra) > 0 {
		return fmt.Errorf("unknown argument(s): %v", extra)
	}
	for _, k := range keys {
		if _, ok := args[k]; !ok {
			return fmt.Errorf("missing argument %q", k)
		}
	}
	return nil
}

// intIn parses a whole number in [lo, hi] written in its canonical form (no sign, no leading zero, no spaces).
func intIn(args map[string]string, key string, lo, hi int) (int, error) {
	v := args[key]
	n, err := strconv.Atoi(v)
	if err != nil || strconv.Itoa(n) != v || n < lo || n > hi {
		return 0, fmt.Errorf("argument %q must be a whole number from %d to %d", key, lo, hi)
	}
	return n, nil
}

// retagRunningImages mirrors RETAG_RUNNING_IMAGES (apps/hub-api src/server-ops/cleanup-script.ts).
const retagRunningImages = "for c in $(docker ps -aq --filter name=tugra_); do ref=$(docker inspect -f '{{.Config.Image}}' \"$c\" 2>/dev/null) || continue; " +
	"case \"$ref\" in tugra_*:*) ;; *) continue;; esac; docker image inspect \"$ref\" >/dev/null 2>&1 && continue; " +
	"id=$(docker inspect -f '{{.Image}}' \"$c\") && docker tag \"$id\" \"$ref\" && echo \"TUGRA_RETAGGED $ref\"; done; true"

// cleanupPrune mirrors buildCleanupScript (apps/hub-api src/server-ops/cleanup-script.ts): the scoped, rollback-safe host cleanup.
func cleanupPrune(args map[string]string) (string, error) {
	if err := only(args, "volumes", "retentionHours", "cacheKeepGb"); err != nil {
		return "", err
	}
	if v := args["volumes"]; v != "true" && v != "false" {
		return "", fmt.Errorf(`argument "volumes" must be "true" or "false"`)
	}
	hours, err := intIn(args, "retentionHours", 1, 24*365)
	if err != nil {
		return "", err
	}
	keepGb, err := intIn(args, "cacheKeepGb", 1, 500)
	if err != nil {
		return "", err
	}
	steps := []string{
		retagRunningImages,
		"docker image prune -f",
		"docker builder prune -af --filter until=" + strconv.Itoa(hours) + "h",
		"docker builder prune -af --keep-storage " + strconv.Itoa(keepGb) + "GB",
	}
	if args["volumes"] == "true" {
		steps = append(steps, "docker volume prune -f")
	}
	out := "rc=0; "
	for _, s := range steps {
		out += s + " || rc=1; "
	}
	return out + "exit $rc", nil
}
