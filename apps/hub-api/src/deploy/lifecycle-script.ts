/**
 * LIFECYCLE ARTIFACTS. A compose app's stop / start / restart / logs / down used to run `docker compose -f <file on disk>`, so
 * whatever file happened to be there decided what `down -v` removed. Now a file-driven lifecycle command runs only against a
 * VALIDATED artifact:
 *
 *   - a deploy writes the new compose to `<name>.next.yml`, runs `up` against it, and PUBLISHES it (rename to the active name,
 *     then a marker holding the file's sha256) only after the deploy succeeded - a failed deploy leaves the previous artifact
 *     and marker alone;
 *   - a lifecycle command first checks that the active file still hashes to the marker; if it does not (a stack that has never
 *     had a validated deploy, or a file that changed since), it does NOT read the file: it acts on the stack's Docker objects,
 *     found by the labels Compose itself stamped on them (project name, and the project's working directory for a stored
 *     compose), until the first validated deploy.
 *
 * A tenant cannot give a container `com.docker.compose.*` labels (the policy refuses the namespace). One that has them from its image is told
 * apart by its name (see composeMembersCmd), so the objects found are the stack's own.
 */
import { composeMembersCmd } from "../common/compose-members";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

export type LifecycleOp = { kind: "stop" } | { kind: "start" } | { kind: "restart" } | { kind: "logs"; tail: number } | { kind: "down"; volumes: boolean; anonymousVolumes?: boolean };

/** Shell lines that publish a validated artifact: rename it into place, then record its hash. Only reached after `up` succeeded. */
export function publishArtifactSteps(next: string, file: string, marker: string): string[] {
  return [`mv -f ${shq(next)} ${shq(file)}`, `sha256sum ${shq(file)} | cut -d' ' -f1 > ${shq(marker)}`, `chmod 600 ${shq(marker)}`];
}

/** True (shell test) when the active artifact is the validated one the marker vouches for. */
export function artifactGate(file: string, marker: string): string {
  return `[ -f ${shq(marker)} ] && [ -f ${shq(file)} ] && [ "$(sha256sum ${shq(file)} 2>/dev/null | cut -d' ' -f1)" = "$(cat ${shq(marker)} 2>/dev/null)" ]`;
}

/** The same operation on the stack's Docker objects, found by Compose's own labels (no compose file is read). */
export function labelLifecycleSteps(project: string, workingDir: string | null, op: LifecycleOp): string[] {
  const flags = workingDir ? `--filter label=com.docker.compose.project.working_dir=${shq(workingDir)}` : undefined;
  const members = composeMembersCmd(project, { all: true, strict: true, flags });
  const ids = `TUGRA_IDS=$({ ${members}; } 2>/dev/null)`;
  // START / RESTART must find the stack: an empty match (the stack is gone) or a failed Docker lookup is a FAILURE, never "nothing to do"
  // (the API would otherwise mark a missing stack RUNNING). stop / logs / down stay idempotent.
  const found = (verb: string): string[] => [
    `TUGRA_IDS=$(${members}) || { echo "TUGRA: could not look up this stack's containers (the Docker lookup failed)" >&2; exit 1; }`,
    `[ -n "$TUGRA_IDS" ] || { echo "TUGRA: no container of this stack was found on this server, so nothing was ${verb}ed" >&2; exit 1; }`,
    `docker ${verb} $TUGRA_IDS`,
  ];
  switch (op.kind) {
    case "stop":
      return [ids, `[ -z "$TUGRA_IDS" ] || docker stop $TUGRA_IDS`];
    case "start":
      return found("start");
    case "restart":
      return found("restart");
    case "logs":
      return [ids, `for TUGRA_C in $TUGRA_IDS; do docker logs --tail ${op.tail} "$TUGRA_C" 2>&1; done`];
    case "down": {
      // anonymousVolumes: the containers' anonymous volumes go with them (`docker rm -v` never removes a named volume)
      const lines = [ids, `[ -z "$TUGRA_IDS" ] || docker rm -f ${op.anonymousVolumes ? "-v " : ""}$TUGRA_IDS >/dev/null 2>&1`];
      // The project's networks (by label) once its containers are gone; its volumes only on an explicit `-v`.
      lines.push(`TUGRA_NETS=$(docker network ls -q --filter label=com.docker.compose.project=${project} 2>/dev/null); [ -z "$TUGRA_NETS" ] || docker network rm $TUGRA_NETS >/dev/null 2>&1 || true`);
      if (op.volumes) lines.push(`TUGRA_VOLS=$(docker volume ls -q --filter label=com.docker.compose.project=${project} 2>/dev/null); [ -z "$TUGRA_VOLS" ] || docker volume rm $TUGRA_VOLS >/dev/null 2>&1 || true`);
      return lines;
    }
  }
}

/** `if <validated artifact>; then <compose command>; else <label operation>; fi` */
export function gatedLifecycle(gate: string, composeCmd: string, fallback: string[]): string[] {
  return [`if ${gate}; then`, `  ${composeCmd}`, `else`, `  echo "TUGRA: no validated deploy artifact for this stack yet - acting on its Docker objects by their Compose labels"`, ...fallback.map((l) => `  ${l}`), `fi`];
}
