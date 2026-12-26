import { isMarkNonce } from "./build-cap";
import { APP_LINE } from "./failure-reason";

/** How much of the failed container's own log is copied into the deploy log. */
const DIAG_LINES = 20;
const DIAG_LINE_CHARS = 400;
/** Cuts a long line at a space: a secret has none, so what is left never ends in the first half of one, which masking could not know. */
const SHORT_LINES = `awk 'length($0) > ${DIAG_LINE_CHARS} { s = substr($0, 1, ${DIAG_LINE_CHARS}); if (!sub(/[ \\t][^ \\t]*$/, "", s)) s = ""; $0 = s " …" } { print }'`;

/**
 * `tugra_diag <container>`: what the script says about a new version that did not pass its health check, called BEFORE that container is
 * removed (after it, nothing of it is left to look at). It copies the last lines of the container's log, each with a prefix so none of them
 * can read as one of Tugra's own, and prints one signed reason:
 *  - `app_exited`: the container is not running, or Docker already restarted it;
 *  - `port_problem`: it runs and listens on the port the check asks, but on 127.0.0.1 only. Read from the container's own `/proc/net/tcp`
 *    by the image the check already uses, so it works for an image with no shell;
 *  - `health_check`: it runs, and the check still failed. When it listens on other ports but not on this one, `port_problem` is added as
 *    evidence: probably the wrong port, but an app that opens this port later looks the same.
 * Best effort: runs under `set +e`, always returns 0, never changes the outcome. Nothing without a nonce, so such a script stays as it was.
 */
export function diagnoseFunction(nonce: string | null | undefined, o: { port: number | null; probeImage: string }): string[] {
  if (!isMarkNonce(nonce)) return [];
  const mark = (reason: string) => `echo "TUGRA_FAILURE=${reason}:${nonce}"`;
  const port = Number.isInteger(o.port) && (o.port as number) > 0 && (o.port as number) < 65536 ? (o.port as number) : null;
  return [
    "tugra_diag() {",
    `  TUGRA_DS=$(docker inspect --format '{{.State.Status}} {{.RestartCount}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$1" 2>/dev/null) || TUGRA_DS=""`,
    `  case "$TUGRA_DS" in ""|created*) return 0 ;; esac`, // never started: Docker's own error is the reason
    `  echo "TUGRA: the last lines of the new version's own log:"`,
    `  docker logs --tail ${DIAG_LINES} "$1" 2>&1 | tail -n ${DIAG_LINES} | tr '\\r' ' ' | ${SHORT_LINES} | sed 's/^/${APP_LINE}/'`,
    `  docker inspect --format '{{if .State.Health}}{{range .State.Health.Log}}{{println .Output}}{{end}}{{end}}' "$1" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 3 | tr '\\r' ' ' | ${SHORT_LINES} | sed 's/^/${APP_LINE}health check: /'`,
    // a here-string, not `set --`: the function's own argument is still needed
    `  TUGRA_D1=\${TUGRA_DS%% *}; TUGRA_DR=\${TUGRA_DS#* }; TUGRA_D2=\${TUGRA_DR%% *}; TUGRA_DR=\${TUGRA_DR#* }; TUGRA_D3=\${TUGRA_DR%% *}; TUGRA_D4=\${TUGRA_DR#* }`,
    `  if [ "$TUGRA_D1" != running ] || [ "\${TUGRA_D2:-0}" != 0 ]; then`,
    `    TUGRA_DM=""; [ "$TUGRA_D4" != true ] || TUGRA_DM=", killed for memory"`,
    `    if [ "$TUGRA_D1" = running ]; then echo "TUGRA: the new version keeps stopping after it starts (restarted $TUGRA_D2 times$TUGRA_DM)"; else echo "TUGRA: the new version stopped after it started (exit code $TUGRA_D3$TUGRA_DM)"; fi`,
    `    ${mark("app_exited")}`,
    "    return 0",
    "  fi",
    ...(port === null
      ? [`  echo "TUGRA: the new version is running but its health check did not pass"`]
      : [
          `  TUGRA_PT=$(docker run --rm --network "container:$1" --entrypoint cat ${o.probeImage} /proc/net/tcp /proc/net/tcp6 2>/dev/null)`,
          `  TUGRA_PO=" "; TUGRA_PL=" "`,
          // state 0A is LISTEN; the address is hex, in the host's byte order. 127.0.0.11 is Docker's own DNS, not the app.
          `  for TUGRA_A in $(printf '%s\\n' "$TUGRA_PT" | awk '$4 == "0A" { print $2 }' | sort -u | head -n 50); do`,
          `    TUGRA_N=$(printf '%d' "0x\${TUGRA_A##*:}" 2>/dev/null) || continue`,
          `    case "\${TUGRA_A%:*}" in 0B00007F) continue ;; ??????7F|00000000000000000000000001000000|0000000000000000FFFF0000??????7F) case "$TUGRA_PL" in *" $TUGRA_N "*) ;; *) TUGRA_PL="$TUGRA_PL$TUGRA_N " ;; esac ;; *) case "$TUGRA_PO" in *" $TUGRA_N "*) ;; *) TUGRA_PO="$TUGRA_PO$TUGRA_N " ;; esac ;; esac`,
          "  done",
          `  if [ -z "$TUGRA_PT" ]; then echo "TUGRA: the new version is running but its health check did not pass"`,
          `  else case "$TUGRA_PO" in`,
          `    *" ${port} "*) echo "TUGRA: the new version listens on port ${port}, but its health check did not pass" ;;`,
          `    *) case "$TUGRA_PL" in`,
          `      *" ${port} "*) echo "TUGRA: the new version listens on port ${port} only inside its own container (127.0.0.1); it has to listen on 0.0.0.0"; ${mark("port_problem")}; return 0 ;;`,
          `      esac`,
          `      if [ "$TUGRA_PO" != " " ]; then echo "TUGRA: nothing in the new version listens on port ${port}; it listens on:$(printf %s "$TUGRA_PO" | sed 's/ *$//')"; echo "TUGRA_EVIDENCE=port_problem:${nonce}"`,
          `      else echo "TUGRA: the new version is running, but nothing in it listens on port ${port} yet"; fi ;;`,
          "  esac; fi",
        ]),
    `  ${mark("health_check")}`,
    "  return 0",
    "}",
  ];
}

/** The call, when {@link diagnoseFunction} was emitted. `|| true`: under any shell option it never ends the script. */
export function diagnoseCall(nonce: string | null | undefined, container: string): string[] {
  return isMarkNonce(nonce) ? [`tugra_diag ${container} || true`] : [];
}
