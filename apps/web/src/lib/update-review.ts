import { formatFixed } from "./format";
import type { InstanceUpdateRun, UpdateAffectedApps } from "./types";
import type { ProgressData } from "../components/progress-view";

/** mm:ss (minutes keep growing past 59: an update never needs an hours field). */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** Bytes as the "19.6 GB" / "512 MB" the update helper prints (binary units), so the panel and the server log agree. */
export function formatBytes(bytes: number): string {
  const gib = 1024 ** 3;
  return bytes >= gib ? `${formatFixed(bytes / gib, 1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

export const updateReviewHref = (runId?: string) => (runId ? `/settings/update?run=${encodeURIComponent(runId)}` : "/settings/update");
export const UPDATE_SETTINGS_HREF = "/settings?tab=instance&section=backups#updates";

const SECTION: Record<UpdateAffectedApps["stopping"][number]["setting"], string> = {
  compose: "build", image: "build", source: "build", options: "build", labels: "build", folders: "storage", networks: "domains",
};
/** Where the setting that stops an app is edited. */
export const appSettingHref = (a: { appId: string; setting: keyof typeof SECTION }) => `/apps/${encodeURIComponent(a.appId)}?section=${SECTION[a.setting]}`;

/** One step of a procedure on the hub's server: what it does (an `instanceUpdate.cmd` key) and the command, if there is one. */
export interface Step {
  key: string;
  command?: string;
}

const COMPOSE = "docker compose --env-file .env -f deploy/docker-compose.yml";
/** A value as one word of a shell command. */
export const shellWord = (v: string) => (/^[\w./+:@%=-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);
const folder = (checkout: string | null): Step => (checkout ? { key: "folder", command: `cd ${shellWord(checkout)}` } : { key: "folderUnknown", command: "cd /opt/tugra" });

/**
 * Going back by hand after an update that worked. The old settings file goes back whole: it holds the version AND the image digests, and
 * a pinned digest would win over a version that was only edited. The database is created anew from the snapshot, so nothing the newer
 * release added is left for a later update to trip over.
 */
export function goBackSteps(o: { checkout: string | null; snapshot?: string | null; pattern?: { dir: string | null; from: string; to: string }; files?: string | null }): Step[] {
  const pick = o.snapshot
    ? `SNAPSHOT=${shellWord(o.snapshot)}`
    : `SNAPSHOT=$(ls -t ${shellWord(o.pattern?.dir ?? "backups")}/pre-update-${shellWord(o.pattern?.from ?? "")}-to-${shellWord(o.pattern?.to ?? "")}-*.dump | head -n 1); echo "$SNAPSHOT"`;
  return [
    folder(o.checkout),
    { key: "snapshot", command: pick },
    { key: "keepEnv", command: "cp -p .env .env.before-going-back" },
    { key: "stop", command: `${COMPOSE} stop hub-api web agent` },
    { key: "env", command: 'cp -p "${SNAPSHOT%.dump}.env" .env' },
    ...(o.files ? [{ key: "files", command: `cp -a ${shellWord(`${o.files}/files`)}/. ./` }] : []),
    { key: "database", command: `${COMPOSE} exec -T postgres pg_restore -U tugra -d postgres --clean --if-exists --create < "$SNAPSHOT"` },
    // the old database still says "update by itself": without this the panel would install the newer release again
    { key: "autoOff", command: `${COMPOSE} exec -T postgres psql -U tugra -d tugra -c 'UPDATE "InstanceSettings" SET "autoUpdate" = false'` },
    { key: "start", command: `${COMPOSE} up -d` },
    { key: "check" },
  ];
}

/** After an update whose rollback could not be confirmed: put the previous version back by hand. Null when the helper did not name it. */
export function recoverySteps(run: Pick<InstanceUpdateRun, "checkout" | "recovery">): Step[] | null {
  const r = run.recovery;
  if (!r) return null;
  const set = (key: string, value: string) => `sed -i 's/^${key}=.*/${key}=${value}/' .env`;
  return [
    folder(run.checkout),
    ...(r.filesDir ? [{ key: "files", command: `cp -a ${shellWord(`${r.filesDir}/files`)}/. ./` }] : []),
    { key: "version", command: [set("TUGRA_VERSION", r.version), ...(r.pins ? [set("TUGRA_HUB_DIGEST", r.hubDigest), set("TUGRA_WEB_DIGEST", r.webDigest)] : [])].join(" && ") },
    { key: "up", command: `${COMPOSE} up -d --no-deps hub-api web` },
    { key: "check" },
  ];
}

export type ProgressKey = "queued" | "snapshot" | "pull" | "recreate" | "reconnect";
export type ProgressState = "done" | "active" | "pending" | "failed";
const ORDER: ProgressKey[] = ["queued", "snapshot", "pull", "recreate", "reconnect"];

/** Where an update stands. `unreachable`: the panel does not answer, which is expected while its containers are replaced. */
export function updateProgress(run: Pick<InstanceUpdateRun, "status" | "phase" | "steps">, unreachable = false): { key: ProgressKey; state: ProgressState; ms: number | null }[] {
  const reported = run.steps[run.steps.length - 1]?.step;
  const byPhase: ProgressKey = run.phase === "pulling" ? "pull" : run.phase === "recreating" ? "recreate" : "queued";
  const at = ORDER.indexOf(run.status === "running" && unreachable ? "reconnect" : (reported ?? byPhase));
  const ended = run.status !== "running";
  return ORDER.map((key, i) => ({
    key,
    ms: run.steps.find((s) => s.step === key)?.durationMs ?? null,
    state: run.status === "succeeded" || i < at ? "done" : i > at ? "pending" : ended ? "failed" : "active",
  }));
}

/** A running update as shared progress data: its steps, and since when it runs. */
export function updateRunProgress(run: Pick<InstanceUpdateRun, "status" | "phase" | "steps" | "startedAt">, unreachable = false): ProgressData {
  const items = updateProgress(run, unreachable).map((s) => ({ id: s.key, name: s.key, state: s.state === "active" ? ("running" as const) : s.state }));
  return { items, total: items.length, done: items.filter((i) => i.state === "done").length, failed: items.filter((i) => i.state === "failed").length, startedAt: run.startedAt };
}

/** The first lines of the release notes as plain points. */
export function notePoints(notes: string | null, max = 6): string[] {
  return (notes ?? "").split("\n").map((l) => l.replace(/^[\s#*-]+/, "").trim()).filter(Boolean).slice(0, max);
}
