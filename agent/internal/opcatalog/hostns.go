package opcatalog

import (
	"encoding/base64"
	"strconv"
	"strings"
)

// The host-namespaces wrapper, mirroring onHostNamespaces (apps/hub-api src/common/host-exec.ts) byte for byte: a throwaway privileged
// helper of the agent's OWN image (`$TUGRA_AGENT_IMAGE`, never pulled) enters PID 1's namespaces and runs the script with the host's shell.
// Every unmet precondition prints `TUGRA_HOST_UNAVAILABLE reason=...` and exits 1; there is never a fallback to the agent's container.

const hostUnavailableMark = "TUGRA_HOST_UNAVAILABLE"

const nsRunner = `export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; S=$(printf %s "$TUGRA_HX_B64" | base64 -d); if command -v bash >/dev/null 2>&1; then exec bash -c "$S" </dev/null; fi; exec sh -c "$S" </dev/null`

// onHostNamespaces wraps `script` (a catalog-built script, never a hub-supplied one) to run in the host's namespaces for at most deadlineSec.
func onHostNamespaces(script string, deadlineSec int) string {
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	return strings.Join([]string{
		`IMG="${TUGRA_AGENT_IMAGE:-}"`,
		`[ -n "$IMG" ] || { echo "` + hostUnavailableMark + ` reason=no-image"; exit 1; }`,
		`HN="tugra-hx-$$-$(date +%s)"`,
		`trap 'docker rm -f "$HN" >/dev/null 2>&1' EXIT`,
		`docker run --rm --pull never --name "$HN" --label tugra.role=host-ns-helper \`,
		`  --privileged --pid=host --userns=host --network none \`,
		`  -e TUGRA_AGENT_IMAGE="$IMG" -e TUGRA_HX_B64='` + b64(script) + `' -e TUGRA_HX_RUN='` + b64(nsRunner) + `' --entrypoint sh "$IMG" -c '`,
		`[ "$(readlink /proc/1/ns/mnt)" != "$(readlink /proc/self/ns/mnt)" ] || { echo "` + hostUnavailableMark + ` reason=not-host-pid"; exit 1; }`,
		`grep -Eq "^ *0 +0 +4294967295$" /proc/self/uid_map || { echo "` + hostUnavailableMark + ` reason=userns"; exit 1; }`,
		`command -v nsenter >/dev/null 2>&1 || { echo "` + hostUnavailableMark + ` reason=no-nsenter"; exit 1; }`,
		`exec timeout -k 5 ` + strconv.Itoa(deadlineSec) + ` nsenter -t 1 -m -u -i -n -p -- /bin/sh -c "$(printf %s "$TUGRA_HX_RUN" | base64 -d)"`,
		`'`,
		``,
	}, "\n")
}

// hostJournalVacuum mirrors onHostNamespaces(buildJournalVacuumScript(keepMb), { deadlineSec: 55 }) (cleanup-runner.service.ts): trim the
// host's systemd journal to keepMb (50..20000 MB), rotating first; best effort.
func hostJournalVacuum(args map[string]string) (string, error) {
	if err := only(args, "keepMb"); err != nil {
		return "", err
	}
	mb, err := intIn(args, "keepMb", 50, 20000)
	if err != nil {
		return "", err
	}
	inner := "command -v journalctl >/dev/null 2>&1 || exit 0; journalctl --rotate >/dev/null 2>&1; journalctl --vacuum-size=" + strconv.Itoa(mb) + "M 2>&1 | tail -1"
	return onHostNamespaces(inner, 55), nil
}
