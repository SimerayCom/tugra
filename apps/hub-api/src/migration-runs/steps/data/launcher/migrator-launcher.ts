/**
 * The same-host migrator launcher (the `agent` source runner): hub-built scripts that start, observe and stop the
 * one-click migrator on the host the Tugra agent runs on (a same-host takeover: the target IS the source host).
 *
 * The launcher reuses the hub's own `GET /install/migrator.sh` (fetched from the hub that minted the token), so the hardened
 * `docker run` of the migrator (cap-drop ALL, read-only, tmpfs spool, the socket as the only mount, a memory cap) has a
 * single source of truth. What this file adds is only the unattended, detached, resumable wrapper:
 *
 *  - the migration token is written ONCE to a 0600 file in a 0700 run directory; the detached runner reads it into its
 *    own shell variable, deletes the file, and hands it to `migrator.sh` through the ENVIRONMENT of that one process.
 *    It is on NO docker / migrator / curl argv. (The agent executes a command as `bash -c <script>`, so the script text
 *    itself, which contains the token once, is visible in that shell's argv for the duration of the launch call: the same
 *    exposure class as every hub-built script that carries a database password. The run's token is short-lived, scoped
 *    to one op and revoked when DATA_FINAL ends.)
 *  - the run is idempotent: a second launch for the same (run, attempt) answers `already` and starts nothing, also when it
 *    comes while the first one is still fetching migrator.sh (`launchLock`),
 *  - the exit code and the single JSON result line land in the run directory, so a hub restart or an agent self-update
 *    never loses the outcome (the migrator CONTAINER keeps running across an agent restart; `status` also looks for it),
 *  - flags are charset-validated words (see `assertSafeFlags`), the hub base is validated like `buildMigrationCommand`.
 */
import { assertSafeBase } from "../../../../importer/migration-command";
import { isMigrationToken } from "../../../../importer/migration-token";
import { assertSafeFlags } from "../data-logic";
import { shq } from "../source-control/source-scripts";

export const MIGRATE_RUN_ROOT = "/etc/tugra/migrate";
/** The migrator.sh container name prefix (`tugra-migrator-$$`). */
export const MIGRATOR_CONTAINER_PREFIX = "tugra-migrator-";

const RUN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** The step a launch belongs to: DATA_SEED and DATA_FINAL each count their own attempts from 1, so the directory names the step. */
export type LaunchTag = "seed" | "final";
const TAG_RE = /^(seed|final)$/;

export function launcherDir(runId: string, attempt: number, root = MIGRATE_RUN_ROOT, tag?: LaunchTag): string {
  if (!RUN_ID_RE.test(runId) || !Number.isInteger(attempt) || attempt < 0 || attempt > 9999) throw new Error("invalid launcher id");
  if (!/^\/[A-Za-z0-9._/-]+$/.test(root)) throw new Error("invalid launcher root");
  if (tag !== undefined && !TAG_RE.test(tag)) throw new Error("invalid launcher tag");
  return tag ? `${root}/${runId}-${tag}-${attempt}` : `${root}/${runId}-${attempt}`;
}

export interface LaunchInput {
  runId: string;
  attempt: number;
  hubBase: string;
  token: string;
  flags: readonly string[];
  root?: string;
  /** Which step launches (part of the run directory name); absent = the pre-tag layout, still readable for an in-flight run. */
  tag?: LaunchTag;
}

const RUN_SH = [
  "#!/bin/sh",
  "# detached runner written by the Tugra hub: reads the token once, drops the file, runs migrator.sh, records the result",
  "exec 9<&-", // the launch lock belongs to the launch (see launchLock), not to the hours the migrator runs
  'D=$1',
  // a launch that was cut off before it marked the run as started must not leave a run nobody knows about
  'i=0; while [ ! -e "$D/started" ]; do i=$((i+1)); if [ $i -gt 30 ]; then rm -f "$D/tok"; exit 1; fi; sleep 1; done',
  'T=$(cat "$D/tok"); rm -f "$D/tok"',
  "set --",
  'while IFS= read -r f; do set -- "$@" "$f"; done < "$D/flags"',
  'H=$(cat "$D/hub")',
  'TUGRA_MIGRATION_TOKEN=$T sh "$D/migrator.sh" --hub "$H" "$@" >"$D/out" 2>"$D/err" </dev/null',
  // renamed into place: a reader sees no result or the whole one, never an empty file
  'echo $? >"$D/rc.tmp" && mv "$D/rc.tmp" "$D/rc"',
];

/**
 * Starts the runner and marks the run as started. `started` is what makes a run exist for the status script and for a second
 * launch, and both take a run without a live process for one that died (a second launch then starts it again). So the runner's
 * pid is on disk before the mark, and never changes after it; the runner waits for the mark before it does anything.
 */
const START_RUNNER = [
  'if command -v setsid >/dev/null 2>&1; then setsid sh "$D/run.sh" "$D" >/dev/null 2>&1 </dev/null & else nohup sh "$D/run.sh" "$D" >/dev/null 2>&1 </dev/null & fi',
  'echo $! > "$D/pid"',
  ': > "$D/started"',
];

/** Output marker prefixes. */
export const LAUNCH_MARK = "TUGRA_LAUNCH";
export const MIG_MARK = "TUGRA_MIG";
export const MIG_OUT_MARK = "TUGRA_MIG_OUT";

/** Seconds a launch waits for another one on the same host; below the hub's timeout of the launch call (60 s). */
const LAUNCH_LOCK_WAIT_SEC = 30;
/** Longest download of migrator.sh (a few KB): a hub that hangs must not keep the lock, nor outlast the launch waiting for it. */
const FETCH_MAX_SEC = 25;

/**
 * One launch at a time on a host. `started` only appears once migrator.sh has been fetched, so without this a second launch that
 * comes during the download starts a second migrator. A kernel lock (flock) on the directory of the runs, held from the first look at the run
 * to the end of the launch: it ends with the launch however that ends, so there is no stale lock to break. The launch that waited
 * then sees what the first one did: `already`, or nothing (its download failed) and it launches itself. Fails closed without flock.
 */
function launchLock(dir: string): string[] {
  return [
    `R=${shq(dir.slice(0, dir.lastIndexOf("/")))}`,
    `command -v flock >/dev/null 2>&1 || { printf '${LAUNCH_MARK}\\tno-flock\\n'; exit 0; }`,
    `mkdir -p "$R" || { printf '${LAUNCH_MARK}\\tmkdir-failed\\n'; exit 0; }`,
    'exec 9<"$R"',
    "w=0",
    `until flock -n 9; do w=$((w+1)); if [ $w -gt ${LAUNCH_LOCK_WAIT_SEC} ]; then printf '${LAUNCH_MARK}\\tbusy\\n'; exit 0; fi; sleep 1; done`,
  ];
}

/**
 * The launch script as a TEMPLATE for the `coolify-host-loop` runner: the same detached, idempotent, token-by-file launch as
 * {@link buildLaunchScript}, but nothing run-specific is baked in. The token, the hub base and the flags arrive in the shell
 * variables `L_TOKEN`, `L_HUB` and `L_FLAGS` (newline-joined) that a PRELUDE of plain assignments defines in front of the text,
 * so one copy of the template serves every host (each host only gets its own `--only` flags) and the token appears once in the
 * script the operator pastes.
 *
 * A host is launched again (its earlier run directory is archived as `<dir>.prev-*`) whenever the earlier launch cannot be what the
 * operator now asks for: it ended with a migrator exit other than 0 (1 = partial: the cause was fixed and the operator runs the
 * script again; the migrator is idempotent and skips what is done), it vanished (no exit code, no process, no migrator
 * container), or it finished clean with DIFFERENT flags (the plan changed, `--stop-source` was added). `L_RELAUNCH=1` forces
 * that for a clean finish with the same flags too. A launch that is still running is never touched (`already`: re-attach), and
 * a clean finish with the same flags answers `already` (the operator re-running to look at the result).
 * Every value the prelude carries was validated by the caller (token, hub base, flag words), so none needs quoting
 * beyond the single quotes the prelude puts around it.
 */
export function buildLaunchTemplate(i: { runId: string; attempt: number; root?: string; tag?: LaunchTag }): string {
  const dir = launcherDir(i.runId, i.attempt, i.root, i.tag);
  const d = shq(dir);
  return [
    "set -u",
    "umask 077",
    `D=${d}`,
    ...launchLock(dir),
    "FS=$(printf '%s' \"$L_FLAGS\" | cksum | cut -d' ' -f1)",
    'if [ -e "$D/started" ]; then',
    "  redo=0",
    // Is it gone? Asked BEFORE the result is read: the result is the runner's last write, so a run that is gone has already left it.
    // The other way round, a run that ends between the two looks would pass for one that vanished, and be started a second time.
    "  gone=0",
    '  if [ ! -f "$D/rc" ] && ! kill -0 "$(cat "$D/pid" 2>/dev/null)" 2>/dev/null && [ -z "$(docker ps -q --filter \'name=^' + MIGRATOR_CONTAINER_PREFIX + "' 2>/dev/null </dev/null)\" ]; then gone=1; fi",
    '  if [ -f "$D/rc" ]; then',
    '    case "$(cat "$D/rc")" in',
    '      0) if [ "$L_RELAUNCH" = 1 ] || { [ -f "$D/flagsum" ] && [ "$(cat "$D/flagsum")" != "$FS" ]; }; then redo=1; fi ;;',
    "      *) redo=1 ;;",
    "    esac",
    '  elif [ "$gone" = 1 ]; then',
    "    redo=1",
    "  fi",
    '  if [ "$redo" = 1 ]; then mv "$D" "$D.prev-$(date +%s)-$$"; fi',
    "fi",
    `if [ -e "$D/started" ]; then printf '${LAUNCH_MARK}\\talready\\n'; exit 0; fi`,
    'mkdir -p "$D" && chmod 700 "$D" || { printf \'' + LAUNCH_MARK + "\\tmkdir-failed\\n'; exit 0; }",
    `printf '%s' "$L_TOKEN" > "$D/tok"`,
    'if [ -n "$L_FLAGS" ]; then printf \'%s\\n\' "$L_FLAGS" > "$D/flags"; else : > "$D/flags"; fi',
    'printf \'%s\\n\' "$FS" > "$D/flagsum"',
    `printf '%s' "$L_HUB" > "$D/hub"`,
    `if ! curl -fsSL --max-time ${FETCH_MAX_SEC} "$L_HUB/install/migrator.sh" -o "$D/migrator.sh" </dev/null 9<&-; then rm -f "$D/tok"; printf '${LAUNCH_MARK}\\tfetch-failed\\n'; exit 0; fi`,
    `cat > "$D/run.sh" <<'TUGRA_RUN_EOF'`,
    ...RUN_SH,
    "TUGRA_RUN_EOF",
    ...START_RUNNER,
    `printf '${LAUNCH_MARK}\\tstarted\\n'`,
    "",
  ].join("\n");
}

export function buildLaunchScript(i: LaunchInput): string {
  const dir = launcherDir(i.runId, i.attempt, i.root, i.tag);
  assertSafeBase(i.hubBase);
  if (!isMigrationToken(i.token)) throw new Error("invalid migration token");
  assertSafeFlags(i.flags);
  const d = shq(dir);
  return [
    "set -u",
    "umask 077",
    `D=${d}`,
    ...launchLock(dir),
    `if [ -e "$D/started" ]; then printf '${LAUNCH_MARK}\\talready\\n'; exit 0; fi`,
    'mkdir -p "$D" && chmod 700 "$D" || { printf \'' + LAUNCH_MARK + "\\tmkdir-failed\\n'; exit 0; }",
    // the ONLY place the token is written: a 0600 file (umask 077), consumed and deleted by the runner
    `printf '%s' ${shq(i.token)} > "$D/tok"`,
    i.flags.length ? `printf '%s\\n' ${i.flags.map(shq).join(" ")} > "$D/flags"` : ': > "$D/flags"',
    `printf '%s' ${shq(i.hubBase)} > "$D/hub"`,
    `if ! curl -fsSL --max-time ${FETCH_MAX_SEC} ${shq(`${i.hubBase}/install/migrator.sh`)} -o "$D/migrator.sh" 9<&-; then rm -f "$D/tok"; printf '${LAUNCH_MARK}\\tfetch-failed\\n'; exit 0; fi`,
    `cat > "$D/run.sh" <<'TUGRA_RUN_EOF'`,
    ...RUN_SH,
    "TUGRA_RUN_EOF",
    ...START_RUNNER,
    `printf '${LAUNCH_MARK}\\tstarted\\n'`,
    "",
  ].join("\n");
}

/** Read-only: where is the run? `none` (never launched), `running`, `finished <rc>` (+ the result line) or `died`. */
export function buildLauncherStatusScript(runId: string, attempt: number, root?: string, tag?: LaunchTag): string {
  const dir = launcherDir(runId, attempt, root, tag);
  return [
    "set -u",
    `D=${shq(dir)}`,
    `if [ ! -e "$D/started" ]; then printf '${MIG_MARK}\\tnone\\n'; exit 0; fi`,
    // Liveness is read BEFORE the result (the runner's last write): a run seen gone has already left its result, if it had one.
    "alive=0",
    'if [ ! -f "$D/rc" ]; then',
    '  if [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; then alive=1; fi',
    `  if [ "$alive" = 0 ] && [ -n "$(docker ps -q --filter 'name=^${MIGRATOR_CONTAINER_PREFIX}' 2>/dev/null </dev/null)" ]; then alive=1; fi`,
    "fi",
    `if [ -f "$D/rc" ]; then`,
    `  printf '${MIG_MARK}\\tfinished\\t%s\\n' "$(cat "$D/rc")"`,
    `  tail -n 1 "$D/out" 2>/dev/null | head -c 65536 | sed 's/^/${MIG_OUT_MARK}\\t/'`,
    "  exit 0",
    "fi",
    `if [ "$alive" = 1 ]; then printf '${MIG_MARK}\\trunning\\n'; else printf '${MIG_MARK}\\tdied\\n'; fi`,
    "",
  ].join("\n");
}

/** Stop only the migrator's OWN containers (`tugra-migrator-*`): it then exits and restarts any source container it stopped. */
export function buildLauncherStopScript(): string {
  return [
    "set -u",
    `for c in $(docker ps -q --filter 'name=^${MIGRATOR_CONTAINER_PREFIX}' 2>/dev/null); do`,
    '  if docker stop -t 30 "$c" >/dev/null 2>&1; then printf \'' + MIG_MARK + "\\tstopped\\n'; else printf '" + MIG_MARK + "\\tfailed\\n'; fi",
    "done",
    `printf '${MIG_MARK}\\tdone\\n'`,
    "",
  ].join("\n");
}

// ───────────────────────────── parsing ─────────────────────────────

export interface MigratorResultItem {
  itemRef: string;
  state: string;
  reason: string | null;
}

export interface MigratorResult {
  /** The migrator's own exit code (0 ok, 1 partial, 3 auth, 4 unreachable, 5 skew, 6 precondition, 130 interrupted, 2 usage). */
  exit: number;
  code: string;
  counts: Record<string, number>;
  items: MigratorResultItem[];
}

export type LauncherStatus =
  | { state: "none" }
  | { state: "running" }
  | { state: "died" }
  | { state: "finished"; rc: number; result: MigratorResult | null };

export type LaunchOutcome = "started" | "already" | "fetch-failed" | "mkdir-failed" | "busy" | "no-flock" | "unknown";
const LAUNCH_ANSWERS: readonly string[] = ["started", "already", "fetch-failed", "mkdir-failed", "busy", "no-flock"] satisfies LaunchOutcome[];

export function parseLaunchOutput(output: string): LaunchOutcome {
  for (const line of output.split("\n")) {
    const f = line.replace(/\r$/, "").split("\t");
    if (f[0] === LAUNCH_MARK && LAUNCH_ANSWERS.includes(f[1])) return f[1] as LaunchOutcome;
  }
  return "unknown";
}

const SAFE_WORD = /^[A-Za-z0-9 _.:/-]{0,80}$/;

/** Reduce the migrator's JSON line to the few fields the run uses. Anything unexpected is dropped; text is charset-limited. */
export function parseMigratorResult(line: string): MigratorResult | null {
  let j: unknown;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  if (o.tool !== "tugra-migrate" || typeof o.exit !== "number" || !Number.isInteger(o.exit)) return null;
  const counts: Record<string, number> = {};
  if (o.counts && typeof o.counts === "object") {
    for (const [k, v] of Object.entries(o.counts as Record<string, unknown>)) if (/^[a-zA-Z]{1,20}$/.test(k) && typeof v === "number" && Number.isFinite(v)) counts[k] = v;
  }
  const items: MigratorResultItem[] = [];
  if (Array.isArray(o.items)) {
    for (const it of o.items.slice(0, 2000)) {
      if (!it || typeof it !== "object") continue;
      const r = it as Record<string, unknown>;
      if (typeof r.itemRef !== "string" || r.itemRef.length > 256 || typeof r.state !== "string" || !SAFE_WORD.test(r.state)) continue;
      items.push({ itemRef: r.itemRef, state: r.state, reason: typeof r.reason === "string" && SAFE_WORD.test(r.reason) ? r.reason : null });
    }
  }
  return { exit: o.exit, code: typeof o.code === "string" && SAFE_WORD.test(o.code) ? o.code : "unknown", counts, items };
}

export function parseLauncherStatus(output: string): LauncherStatus {
  let state: "none" | "running" | "died" | "finished" | null = null;
  let rc: number | null = null;
  let out: string | null = null;
  for (const line of output.split("\n")) {
    const raw = line.replace(/\r$/, "");
    const f = raw.split("\t");
    if (f[0] === MIG_OUT_MARK) {
      out = raw.slice(MIG_OUT_MARK.length + 1);
    } else if (f[0] === MIG_MARK) {
      if (f[1] === "finished" && /^[0-9]{1,3}$/.test(f[2] ?? "")) {
        state = "finished";
        rc = Number(f[2]);
      } else if (f[1] === "none" || f[1] === "running" || f[1] === "died") state = f[1];
    }
  }
  if (state === "finished" && rc !== null) return { state, rc, result: out ? parseMigratorResult(out) : null };
  if (state === "none" || state === "running" || state === "died") return { state };
  return { state: "died" }; // an unreadable answer is never "still running"
}
