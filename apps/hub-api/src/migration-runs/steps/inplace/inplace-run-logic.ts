/**
 * Pure rules of an in-place takeover run (Coolify hub takeover, lane F inside the guided run). No database, no agent, no clock: the
 * step handlers feed these what the takeover looks like and act on what they say. Codes, ids, counts and host names only.
 */
import type { HttpException } from "@nestjs/common";
import { TAKEOVER_BOX_REASONS, certDone, type TakeoverFailureCode, type TakeoverIssueCode } from "@tugra/shared";
import type { GateCheck } from "../../core/dto";
import type { RunSnapshot } from "../../core/run-contract";
import type { RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { checkKey } from "../data/data-logic";
import type { SuiteCheck } from "../data/verify/verify-suite";

/** A run is an in-place takeover when a campaign said so AND its topology is the same-machine swap (nothing else has a machine to take over). */
export const isInPlaceRun = (run: Pick<RunSnapshot, "inPlace" | "topology">): boolean => run.inPlace === true && run.topology === "swap-proxy";

/** How long the domains may keep failing their check right after the ports changed before CUTOVER fails (the owner decides: retry or give back). */
export const INPLACE_VERIFY_DEADLINE_MS = 5 * 60_000;
/** How long CUTOVER waits for every domain to hold a new certificate before it fails (retryable; the owner can give back). */
export const INPLACE_CERT_DEADLINE_MS = 30 * 60_000;
/** Poll interval while certificates are waited for (the hub also sweeps a switched server on its own timer). */
export const INPLACE_POLL_MS = 15_000;

/** Every code the in-place run steps emit (the web has a sentence for each; `run-codes-locale.spec` and the in-place spec check it). */
export const INPLACE_RUN_CODES = [
  "deploy-dark.inplace-plan",
  "deploy-dark.inplace-owner-only",
  "deploy-dark.inplace-server-busy",
  "deploy-dark.inplace-refused",
  "deploy-dark.inplace-probe-unavailable",
  "deploy-dark.inplace-test-failed",
  "deploy-dark.inplace-route-ambiguous",
  "deploy-dark.inplace-no-apps",
  "deploy-dark.inplace-db-login",
  "deploy-dark.inplace-db-spec",
  "deploy-dark.inplace-proxy-routes",
  "deploy-dark.inplace-proxy-routes-carried",
  "deploy-dark.inplace-proxy-unread",
  "deploy-dark.inplace-proxy-flags",
  "deploy-dark.inplace-db-spec-same",
  "deploy-dark.inplace-carry-session",
  "deploy-dark.inplace-carry-consent",
  "deploy-dark.inplace-carry-source",
  "deploy-dark.inplace-carry-gate",
  "deploy-dark.inplace-carry-closed",
  "deploy-dark.inplace-carry-failed",
  "deploy-dark.inplace-carry-stale",
  "deploy-dark.inplace-db-login-same",
  "deploy-dark.inplace-not-tested",
  "deploy-dark.inplace-testing",
  "deploy-dark.inplace-give-back-failed",
  "deploy-dark.inplace-box-blocked",
  "deploy-dark.inplace-volume-pin",
  "deploy-dark.inplace-image-pin",
  "verify.inplace-no-takeover",
  "verify.inplace-not-tested",
  "verify.inplace-domain-checked",
  "verify.inplace-domain-failed",
  "verify.inplace-domain-untested",
  "verify.inplace-switched",
  "verify.inplace-after-switch",
  "verify.inplace-database",
  "verify.inplace-db-login-same",
  "verify.inplace-db-login-differs",
  "verify.inplace-db-login-unreadable",
  "verify.inplace-db-spec-same",
  "verify.inplace-db-spec-differs",
  "verify.inplace-db-spec-unreadable",
  "verify.inplace-service",
  "verify.inplace-app-left-out",
  "verify.inplace-app-runtime-same",
  "verify.inplace-app-runtime-differs",
  "verify.inplace-app-runtime-unreadable",
  "verify.inplace-env-foreign-host",
  "verify.inplace-app-rebuild-runtime",
  "verify.inplace-service-runtime",
  "verify.inplace-service-runtime-same",
  "verify.inplace-service-runtime-differs",
  "verify.inplace-app-worker",
  "verify.inplace-probe-unavailable",
  "verify.inplace-box-blocked",
  "verify.inplace-box-warning",
  "cutover.dry.inplace",
  "cutover.inplace-owner-only",
  "cutover.inplace-server-busy",
  "cutover.inplace-refused",
  "cutover.inplace-not-tested",
  "cutover.inplace-plan-changed",
  "cutover.inplace-agent-offline",
  "cutover.inplace-swap-interrupted",
  "cutover.inplace-host-not-verified",
  "cutover.inplace-certs-pending",
  "cutover.inplace-not-verified",
  "cutover.inplace-give-back-failed",
  "cutover.inplace-probe-unavailable",
  "cutover.inplace-exclusive-policy-failed",
  "cutover.inplace-exclusive-stop-failed",
  "cutover.inplace-exclusive-start-failed",
  "cutover.inplace-swap-stop-failed",
  "cutover.inplace-swap-start-failed",
  "cutover.inplace-fallback-overdue",
  "cutover.inplace-cert-check-unavailable",
  "cutover.inplace-database-start-failed",
  "cutover.inplace-database-verify-failed",
  "cutover.inplace-database-not-ready",
  "cutover.inplace-database-login-failed",
  "cutover.inplace-database-rows-differ",
  "cutover.inplace-database-persistence-differs",
  "cutover.inplace-database-runtime-differs",
  "cutover.inplace-database-unreadable",
  "cutover.inplace-db-login",
  "cutover.inplace-db-spec",
  "cutover.inplace-proxy-routes",
  "cutover.inplace-proxy-unread",
  "cutover.inplace-source-changed",
  "cutover.inplace-app-runtime",
  "cutover.inplace-env-foreign-host",
  "cutover.inplace-service-env",
  "cutover.inplace-proxy-changed",
  "cutover.inplace-carry-session",
  "cutover.inplace-carry-consent",
  "cutover.inplace-carry-source",
  "cutover.inplace-carry-gate",
  "cutover.inplace-carry-closed",
  "cutover.inplace-carry-failed",
  "cutover.inplace-carry-stale",
  "cutover.inplace-service-not-ready",
  "cutover.inplace-service-verify-failed",
  "cutover.inplace-app-not-ready",
  "cutover.inplace-app-runtime-differs",
  "cutover.inplace-reversed",
  "cutover.inplace-swap-error",
  "cutover.inplace-swap-interrupted-restart",
  "cutover.inplace-swap-lost",
  "cutover.inplace-source-unreadable",
  "cutover.inplace-exclusive-gone",
  "cutover.inplace-volume-in-use",
  "cutover.inplace-guard-failed",
  "cutover.inplace-give-back-unproven",
  "cutover.inplace-route-ambiguous",
  "cutover.inplace-baseline-missing",
  "cutover.inplace-box-blocked",
  "cutover.inplace-volume-pin",
  "cutover.inplace-image-pin",
] as const;
export type InPlaceRunCode = (typeof INPLACE_RUN_CODES)[number];

/** The cutover code of each takeover failure (a spec asserts that it covers every {@link TakeoverFailureCode}). */
export const CUTOVER_FAILURE: Readonly<Record<TakeoverFailureCode, InPlaceRunCode>> = {
  probe_unavailable: "cutover.inplace-probe-unavailable",
  exclusive_policy_failed: "cutover.inplace-exclusive-policy-failed",
  exclusive_stop_failed: "cutover.inplace-exclusive-stop-failed",
  exclusive_start_failed: "cutover.inplace-exclusive-start-failed",
  swap_stop_failed: "cutover.inplace-swap-stop-failed",
  swap_start_failed: "cutover.inplace-swap-start-failed",
  give_back_failed: "cutover.inplace-give-back-failed",
  fallback_overdue: "cutover.inplace-fallback-overdue",
  cert_check_unavailable: "cutover.inplace-cert-check-unavailable",
  database_start_failed: "cutover.inplace-database-start-failed",
  database_verify_failed: "cutover.inplace-database-verify-failed",
  database_not_ready: "cutover.inplace-database-not-ready",
  database_login_failed: "cutover.inplace-database-login-failed",
  database_rows_differ: "cutover.inplace-database-rows-differ",
  database_persistence_differs: "cutover.inplace-database-persistence-differs",
  database_runtime_differs: "cutover.inplace-database-runtime-differs",
  database_unreadable: "cutover.inplace-database-unreadable",
  service_not_ready: "cutover.inplace-service-not-ready",
  service_verify_failed: "cutover.inplace-service-verify-failed",
  app_not_ready: "cutover.inplace-app-not-ready",
  app_runtime_differs: "cutover.inplace-app-runtime-differs",
  swap_error: "cutover.inplace-swap-error",
  swap_interrupted: "cutover.inplace-swap-interrupted-restart",
  swap_lost: "cutover.inplace-swap-lost",
  source_unreadable: "cutover.inplace-source-unreadable",
  route_ambiguous: "cutover.inplace-route-ambiguous",
  baseline_missing: "cutover.inplace-baseline-missing",
  exclusive_gone: "cutover.inplace-exclusive-gone",
  volume_in_use: "cutover.inplace-volume-in-use",
  guard_failed: "cutover.inplace-guard-failed",
  give_back_unproven: "cutover.inplace-give-back-unproven",
};

type Step = "deploy-dark" | "cutover";
const REFUSED: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-refused", cutover: "cutover.inplace-refused" };
const OWNER_ONLY: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-owner-only", cutover: "cutover.inplace-owner-only" };
const DB_LOGIN: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-db-login", cutover: "cutover.inplace-db-login" };
const DB_SPEC: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-db-spec", cutover: "cutover.inplace-db-spec" };
const PROXY_ROUTES: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-proxy-routes", cutover: "cutover.inplace-proxy-routes" };
const PROXY_UNREAD: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-proxy-unread", cutover: "cutover.inplace-proxy-unread" };
/** The code of a failed carry (see {@link CarryResult}): one per reason, so each has its own sentence. */
const carryCode = (step: Step, reason: unknown): InPlaceRunCode => {
  const r = reason === "session" || reason === "consent" || reason === "source" || reason === "failed" || reason === "stale" || reason === "closed" ? reason : "gate"; // `blocked` = a basic-auth gate that cannot be carried
  return `${step}.inplace-carry-${r}` as InPlaceRunCode;
};
const BUSY: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-server-busy", cutover: "cutover.inplace-server-busy" };
const BOX_BLOCKED: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-box-blocked", cutover: "cutover.inplace-box-blocked" };
const VOLUME_PIN: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-volume-pin", cutover: "cutover.inplace-volume-pin" };
const IMAGE_PIN: Readonly<Record<Step, InPlaceRunCode>> = { "deploy-dark": "deploy-dark.inplace-image-pin", cutover: "cutover.inplace-image-pin" };
/** The words a box blocker's reason is said with (a fixed set: the web has a sentence for each). */
const boxReason = (r: unknown): string => (typeof r === "string" && (TAKEOVER_BOX_REASONS as readonly string[]).includes(r) ? r : "unreadable");

/**
 * A refusal of the takeover service turned into the run's own code and params. The service speaks Nest exceptions with a stable
 * `code`/message (`takeover_server_busy`, `takeover_control_plane`, ...); the run speaks codes. Anything that is not an HTTP refusal is
 * returned as `null` so the caller rethrows it (a lost lease must never become a step failure).
 */
export function refusalOf(step: Step, e: unknown): { code: InPlaceRunCode; params: Record<string, string>; retryable: boolean } | null {
  const he = e as Partial<HttpException> | null;
  if (!he || typeof he.getStatus !== "function" || typeof he.getResponse !== "function") return null;
  const status = he.getStatus();
  const res = he.getResponse() as unknown;
  const body = res && typeof res === "object" ? (res as { code?: unknown; message?: unknown; reason?: unknown }) : { message: res };
  const raw = typeof body.code === "string" ? body.code : typeof body.message === "string" ? body.message : "refused";
  const reason = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "refused";
  if (status === 403) return { code: OWNER_ONLY[step], params: {}, retryable: false };
  if (status === 409 && raw === "takeover_server_busy") return { code: BUSY[step], params: {}, retryable: true };
  // a database whose Tugra record does not start with the login Coolify's container has: nothing was stopped, the owner's retry plans again and aligns it
  if (status === 409 && raw === "takeover_db_login") return { code: DB_LOGIN[step], params: { database: typeof (body as { database?: unknown }).database === "string" ? String((body as { database?: unknown }).database).slice(0, 80) : "" }, retryable: true };
  // a database whose Tugra container would not run exactly what Coolify's runs (names of the options that differ): nothing was stopped, the owner's retry reads it again
  if (status === 409 && raw === "takeover_db_spec") {
    const b = body as { database?: unknown; flags?: unknown };
    return { code: DB_SPEC[step], params: { database: typeof b.database === "string" ? b.database.slice(0, 80) : "", flags: typeof b.flags === "string" && b.flags ? b.flags.slice(0, 200) : "-" }, retryable: true };
  }
  // Coolify's proxy serves hosts from its own files that Tugra does not carry (or they could not be read): nothing was stopped, the owner's retry reads them again
  if (status === 409 && raw === "takeover_proxy_routes") {
    const b = body as { files?: unknown; unread?: unknown };
    if (b.unread === true || typeof b.files !== "string" || !b.files) return { code: PROXY_UNREAD[step], params: {}, retryable: true };
    return { code: PROXY_ROUTES[step], params: { files: b.files.slice(0, 300) }, retryable: true };
  }
  // Coolify redeployed (or removed) an app since the test: the switch would start Tugra's copy beside Coolify's new container; nothing was stopped, the retry tests again
  // an app that switches with its database would not run exactly like Coolify's container (names only): refused before anything was stopped
  if (status === 409 && raw === "takeover_app_runtime") {
    const b = body as { app?: unknown; flags?: unknown };
    return { code: "cutover.inplace-app-runtime", params: { app: typeof b.app === "string" ? b.app.slice(0, 80) : "", flags: typeof b.flags === "string" && b.flags ? b.flags.slice(0, 200) : "-" }, retryable: true };
  }
  // an app's environment names another project's resource (names only): nothing was stopped, the owner repairs the variables and the retry tests again
  if (status === 409 && raw === "takeover_env_foreign_host") {
    const b = body as { app?: unknown; flags?: unknown };
    return { code: "cutover.inplace-env-foreign-host", params: { app: typeof b.app === "string" ? b.app.slice(0, 80) : "", flags: typeof b.flags === "string" && b.flags ? b.flags.slice(0, 200) : "-" }, retryable: true };
  }
  // a service would not start with the keys and passwords Coolify's containers run with (names only): refused before anything was stopped, the retry reads them again
  if (status === 409 && raw === "takeover_service_env") {
    const b = body as { service?: unknown; flags?: unknown };
    return { code: "cutover.inplace-service-env", params: { service: typeof b.service === "string" ? b.service.slice(0, 80) : "", flags: typeof b.flags === "string" && b.flags ? b.flags.slice(0, 200) : "-" }, retryable: true };
  }
  // Coolify recreated its proxy since the test: refused before anything was stopped, the retry tests again and takes the new one over
  if (status === 409 && raw === "takeover_proxy_changed") return { code: "cutover.inplace-proxy-changed", params: {}, retryable: true };
  if (status === 409 && raw === "takeover_source_changed") return { code: "cutover.inplace-source-changed", params: { app: typeof (body as { app?: unknown }).app === "string" ? String((body as { app?: unknown }).app).slice(0, 80) : "" }, retryable: true };
  // an import made before the move carried what Coolify runs could not be brought up to date (the source could not be read again, or a gate could not be carried): nothing was stopped
  if (status === 409 && raw === "takeover_carry") {
    const b = body as { reason?: unknown; apps?: unknown };
    return { code: carryCode(step, b.reason), params: { apps: typeof b.apps === "string" ? b.apps.slice(0, 200) : "" }, retryable: b.reason !== "stale" };
  }
  // something on the box would lose its address or its database at the switch (or holds a port, or has no backup in Tugra): nothing was stopped,
  // the owner fixes it (named) and tries again
  if (status === 409 && raw === "takeover_box_blocked") {
    const b = body as { container?: unknown; reason?: unknown; count?: unknown };
    return { code: BOX_BLOCKED[step], params: { name: typeof b.container === "string" && b.container ? b.container.slice(0, 80) : "-", why: boxReason(b.reason), count: typeof b.count === "number" ? String(b.count) : "1" }, retryable: true };
  }
  if (status === 409 && raw === "takeover_volume_pin") {
    const b = body as { app?: unknown };
    return { code: VOLUME_PIN[step], params: { app: typeof b.app === "string" && b.app ? b.app.slice(0, 80) : "-" }, retryable: true };
  }
  // the exact image an app runs could not be kept on the server (named): nothing was stopped, the owner fixes the agent and tries again
  if (status === 409 && raw === "takeover_image_pin") {
    const b = body as { app?: unknown; image?: unknown };
    return { code: IMAGE_PIN[step], params: { app: typeof b.app === "string" && b.app ? b.app.slice(0, 80) : "-", image: typeof b.image === "string" && b.image ? b.image.slice(0, 120) : "-" }, retryable: true };
  }
  // an agent that is offline right now is a wait, not a verdict: the takeover is as it was and the owner (or the next poll) tries again
  return { code: REFUSED[step], params: { reason }, retryable: status === 409 || raw === "takeover_server_offline" };
}

/** One line naming Coolify's proxy files and the hosts they serve (names only), as the sentence of the proxy refusal fills it. */
export const proxyFilesLine = (files: ReadonlyArray<{ file: string; routers: ReadonlyArray<{ hosts: readonly string[] }> }>): string =>
  files.map((f) => (f.routers.length ? `${f.file} (${[...new Set(f.routers.flatMap((r) => r.hosts))].join(", ")})` : f.file)).join("; ").slice(0, 300) || "-";

/** What Coolify's proxy files block: files that could not be read at all, or files that serve something Tugra does not carry (named). Null when nothing blocks. */
export function proxyBlock(state: Pick<RunTakeoverState, "proxyConfig">): { unread: true } | { unread: false; files: string } | null {
  const px = state.proxyConfig;
  if (!px) return null;
  if (px.unread === true) return { unread: true };
  const blocking = px.files.filter((f) => f.state === "not_carried" || f.state === "unreadable");
  return blocking.length > 0 ? { unread: false, files: proxyFilesLine(blocking) } : null;
}

/** The takeover was put back by itself (a failed swap reversed cleanly): Coolify serves as before and nothing was lost, so another try is safe. A failed put-back is never one. */
export const isCleanPutBack = (st: Pick<RunTakeoverState, "status" | "failureCode">): boolean => st.status === "FAILED" && st.failureCode !== "give_back_failed";

/** Issues of a database that was left out because the login Coolify's container has could not be read or could not be put on Tugra's record. */
const DB_LOGIN_ISSUES: ReadonlySet<TakeoverIssueCode> = new Set<TakeoverIssueCode>(["db_login_unreadable", "db_login_unaligned"]);

/** The first database that was left out for its login (named by what the screen shows, never a value), or null. The step then fails retryable: the swap must not start without it. */
export function dbLoginBlock(state: Pick<RunTakeoverState, "items">): { database: string; issue: string } | null {
  for (const i of state.items) {
    if (i.kind !== "database" || !i.skipped) continue;
    const issue = (i.issues ?? []).find((x) => DB_LOGIN_ISSUES.has(x));
    if (issue) return { database: i.name.slice(0, 80), issue };
  }
  return null;
}

/** Issues of a database that was left out because what Coolify's container runs (command, settings) could not be read or could not be carried to Tugra's container. */
const DB_SPEC_ISSUES: ReadonlySet<TakeoverIssueCode> = new Set<TakeoverIssueCode>(["db_spec_unreadable", "db_spec_unaligned"]);

/** Issues of an app that was left out because its container would not run exactly like Coolify's (or Coolify's could not be read). */
const APP_RUNTIME_ISSUES: ReadonlySet<TakeoverIssueCode> = new Set<TakeoverIssueCode>(["app_runtime_unreadable", "app_runtime_differs"]);

/** The first database that was left out because Tugra's container would not run exactly what Coolify's runs (its name and the option names that differ, never a value), or null. */
export function dbSpecBlock(state: Pick<RunTakeoverState, "items">): { database: string; issue: string; flags: string } | null {
  for (const i of state.items) {
    if (i.kind !== "database" || !i.skipped) continue;
    const issue = (i.issues ?? []).find((x) => DB_SPEC_ISSUES.has(x));
    if (issue) return { database: i.name.slice(0, 80), issue, flags: (i.spec?.flags ?? []).join(", ").slice(0, 200) || "-" };
  }
  return null;
}

/** What names the database and the reason on the run page when the takeover failed on one: the database that did not look the same, and why (a fixed word). */
export function dbFailureParams(state: Pick<RunTakeoverState, "items">): Record<string, string> {
  const i = state.items.find((x) => x.kind === "database" && !x.skipped && x.verify?.state === "failed");
  if (i) return { database: i.name.slice(0, 80), reason: i.verify?.reason ?? "differs", ...(i.verify?.reason === "runtime_differs" ? { flags: (i.spec?.flags ?? []).join(", ").slice(0, 200) || "-" } : {}) };
  // an app whose container did not run exactly like Coolify's once Tugra started it: named, with the names of what differed
  const a = state.items.find((x) => x.kind !== "database" && x.kind !== "service" && !x.skipped && x.spec && x.spec.state !== "same");
  if (a) return { app: a.name.slice(0, 80), flags: (a.spec?.flags ?? []).join(", ").slice(0, 200) || "-" };
  // an app with no domain whose container did not come up after the switch: named, so the owner knows which one to look at
  const w = state.items.find((x) => !x.skipped && x.ready === "failed");
  return w ? { app: w.name.slice(0, 80) } : {};
}

// ───────────────────────────── what the owner reviews in VERIFY ─────────────────────────────

/**
 * A takeover planned before apps with no domain were part of it left them out as `no_domain`. Nothing is harmless to leave out any more: the switch
 * stops Coolify's databases, so an app left under Coolify (a worker) would lose its database the moment it happens. Such a takeover is planned
 * again, with the app in it, before anything is switched (see `staleWorkers`).
 */
const isLegacyWorkerSkip = (i: { skipped?: boolean; issues?: readonly TakeoverIssueCode[] }): boolean => i.skipped === true && (i.issues ?? []).length > 0 && (i.issues ?? []).every((x) => x === "no_domain");

/** The apps a takeover planned before apps with no domain took part left out for that reason alone (names). Empty = the plan is current. */
export const staleWorkers = (state: Pick<RunTakeoverState, "items">): string[] => state.items.filter(isLegacyWorkerSkip).map((i) => i.name);

const mk = (checkId: string, subject: string, c: Omit<GateCheck, "id" | "subject">): SuiteCheck => ({ ...c, id: checkKey(checkId, subject), checkId, subject });

/**
 * The review of an in-place takeover, as the checks VERIFY shows and binds the owner's approval to. A domain that does not answer the same
 * through Tugra's dark proxy blocks (nobody may accept it); an app that is left out of the takeover and has a domain would LOSE that
 * domain when Coolify's proxy stops, so the owner must accept it by name; an app that shares data with Coolify's copy is checked right
 * after the switch (and the give-back is the answer to a failure there), which is a warning, not a block.
 */
export function inPlaceSuite(state: RunTakeoverState | null): SuiteCheck[] {
  if (!state) return [mk("inplace-takeover", "", { status: "fail", code: "verify.inplace-no-takeover", evidence: "hub-verified" })];
  const out: SuiteCheck[] = [];
  if (state.status !== "TESTING") out.push(mk("inplace-takeover", "", { status: "fail", code: "verify.inplace-not-tested", params: { status: state.status }, evidence: "hub-verified" }));
  if (state.failureCode === "probe_unavailable") out.push(mk("inplace-probe", "", { status: "fail", code: "verify.inplace-probe-unavailable", evidence: "hub-verified" }));
  // what on the box the switch would leave without its address or its database: never left behind by an acknowledgement, the switch does not start
  for (const b of state.coolifySide?.blockers ?? []) out.push(mk("inplace-box", `${b.reason}:${b.name}`, { status: "fail", code: "verify.inplace-box-blocked", params: { name: b.name || "-", why: b.reason }, evidence: "hub-verified" }));
  for (const w of state.coolifySide?.warnings ?? []) out.push(mk("inplace-box-warning", `${w.reason}:${w.name}`, { status: "warn", code: "verify.inplace-box-warning", params: { name: w.name || "-", why: w.reason }, evidence: "hub-verified" }));
  for (const i of state.items) {
    if (i.skipped) {
      const issues = i.issues ?? [];
      // a database whose login could not be matched to Coolify's is never left out by an acknowledgement: the swap does not start
      if (i.kind === "database" && issues.some((x) => DB_LOGIN_ISSUES.has(x))) {
        out.push(mk("inplace-app", i.itemRef, { status: "fail", code: "verify.inplace-db-login-unreadable", params: { app: i.name, issues: issues.slice(0, 6) }, evidence: "hub-verified" }));
        continue;
      }
      // and one whose command and settings could not be carried: the swap does not start either
      if (i.kind === "database" && issues.some((x) => DB_SPEC_ISSUES.has(x))) {
        out.push(mk("inplace-db-spec", i.itemRef, i.spec?.state === "differs" ? { status: "fail", code: "verify.inplace-db-spec-differs", params: { app: i.name, flags: (i.spec.flags ?? []).join(", ") || "-" }, evidence: "hub-verified" } : { status: "fail", code: "verify.inplace-db-spec-unreadable", params: { app: i.name }, evidence: "hub-verified" }));
        continue;
      }
      // an app whose environment names another project's resource is never left out by an acknowledgement: the owner repairs the variables (named), the swap does not start
      if (i.kind !== "database" && i.kind !== "service" && issues.includes("env_foreign_host")) {
        out.push(mk("inplace-app", i.itemRef, { status: "fail", code: "verify.inplace-env-foreign-host", params: { app: i.name, flags: (i.spec?.flags ?? []).join(", ") || "-" }, evidence: "hub-verified" }));
        continue;
      }
      // an app whose container would not run exactly like Coolify's: left out by name with what differs (a site that would lose its address, so the owner accepts it or fixes it)
      if (i.kind !== "database" && i.kind !== "service" && issues.some((x) => APP_RUNTIME_ISSUES.has(x))) {
        out.push(
          mk("inplace-app", i.itemRef, {
            status: "fail",
            code: i.spec?.state === "differs" ? "verify.inplace-app-runtime-differs" : "verify.inplace-app-runtime-unreadable",
            params: { app: i.name, flags: (i.spec?.flags ?? []).join(", ") || "-" },
            ackable: true,
            evidence: "hub-verified",
          }),
        );
        continue;
      }
      // an old plan that left an app with no domain out: the review says what the next plan does, and the cutover plans again before it switches anything
      out.push(
        isLegacyWorkerSkip(i)
          ? mk("inplace-switch", i.itemRef, { status: "warn", code: "verify.inplace-app-worker", params: { app: i.name }, evidence: "hub-verified" })
          : mk("inplace-app", i.itemRef, { status: "fail", code: "verify.inplace-app-left-out", params: { app: i.name, issues: issues.slice(0, 6) }, ackable: true, evidence: "hub-verified" }),
      );
      continue;
    }
    // an app whose running copy was read back and compared with Coolify's container: it runs the same (an app compared at the switch has no line yet)
    if (i.kind !== "database" && i.kind !== "service" && i.spec?.state === "same") out.push(mk("inplace-app-spec", i.itemRef, { status: "pass", code: "verify.inplace-app-runtime-same", params: { app: i.name }, evidence: "hub-verified" }));
    // an app Tugra builds itself runs a new image: it is created with Coolify's settings, but not read back against Coolify's container
    if ((i.kind === undefined || i.kind === "app") && i.buildMode === "rebuild-verify") out.push(mk("inplace-app-spec", i.itemRef, { status: "warn", code: "verify.inplace-app-rebuild-runtime", params: { app: i.name }, evidence: "hub-verified" }));
    // a service runs from its compose file: what Coolify added to its containers beyond the file is not carried, only read back and named
    if (i.kind === "service") {
      const members = i.members ?? [];
      const differs = members.filter((m) => m.spec && m.spec.state !== "same");
      if (differs.length > 0) {
        const flags = differs.map((m) => `${m.name}: ${m.spec?.state === "differs" ? (m.spec.flags ?? []).join(", ") || "-" : "-"}`).join("; ");
        out.push(mk("inplace-service-spec", i.itemRef, { status: "warn", code: "verify.inplace-service-runtime-differs", params: { app: i.name, flags }, evidence: "hub-verified" }));
      } else if (members.length > 0 && members.every((m) => m.spec?.state === "same")) out.push(mk("inplace-service-spec", i.itemRef, { status: "pass", code: "verify.inplace-service-runtime-same", params: { app: i.name }, evidence: "hub-verified" }));
      else out.push(mk("inplace-service-spec", i.itemRef, { status: "warn", code: "verify.inplace-service-runtime", params: { app: i.name }, evidence: "hub-verified" }));
    }
    if (i.kind === "database") {
      // the login of the Tugra record against Coolify's container, by hash: the same, or the fields that differ
      // (a takeover planned before the login was compared has no line: the swap itself still compares it, live, before it starts)
      const lg = i.login;
      if (lg) {
        out.push(
          lg.state === "same"
            ? mk("inplace-db-login", i.itemRef, { status: "pass", code: "verify.inplace-db-login-same", params: { app: i.name }, evidence: "hub-verified" })
            : lg.state === "differs"
              ? mk("inplace-db-login", i.itemRef, { status: "fail", code: "verify.inplace-db-login-differs", params: { app: i.name, fields: (lg.fields ?? []).join(", ") }, evidence: "hub-verified" })
              : mk("inplace-db-login", i.itemRef, { status: "fail", code: "verify.inplace-db-login-unreadable", params: { app: i.name }, evidence: "hub-verified" }),
        );
      }
      // what Coolify's container runs (command, options, env) against what Tugra's will run: the same, or the names that differ
      const sp = i.spec;
      if (sp) {
        out.push(
          sp.state === "same"
            ? mk("inplace-db-spec", i.itemRef, { status: "pass", code: "verify.inplace-db-spec-same", params: { app: i.name }, evidence: "hub-verified" })
            : sp.state === "differs"
              ? mk("inplace-db-spec", i.itemRef, { status: "fail", code: "verify.inplace-db-spec-differs", params: { app: i.name, flags: (sp.flags ?? []).join(", ") || "-" }, evidence: "hub-verified" })
              : mk("inplace-db-spec", i.itemRef, { status: "fail", code: "verify.inplace-db-spec-unreadable", params: { app: i.name }, evidence: "hub-verified" }),
        );
      }
      out.push(mk("inplace-switch", i.itemRef, { status: "warn", code: "verify.inplace-database", params: { app: i.name, level: i.verify?.level ?? "alive" }, evidence: "hub-verified" }));
    } else if ((i.kind === undefined || i.kind === "app") && i.domains.length === 0) out.push(mk("inplace-switch", i.itemRef, { status: "warn", code: "verify.inplace-app-worker", params: { app: i.name }, evidence: "hub-verified" }));
    else if (i.kind === "service" && (i.exclusive || i.afterSwitch)) out.push(mk("inplace-switch", i.itemRef, { status: "warn", code: "verify.inplace-service", params: { app: i.name, members: (i.members ?? []).length }, evidence: "hub-verified" }));
    else if (i.afterSwitch) out.push(mk("inplace-switch", i.itemRef, { status: "warn", code: "verify.inplace-after-switch", params: { app: i.name }, evidence: "hub-verified" }));
    else if (i.exclusive) out.push(mk("inplace-switch", i.itemRef, { status: "warn", code: "verify.inplace-switched", params: { app: i.name }, evidence: "hub-verified" }));
    else
      for (const d of i.domains) {
        const code = d.tempCheck === "ok" ? "verify.inplace-domain-checked" : d.tempCheck === "failed" ? "verify.inplace-domain-failed" : "verify.inplace-domain-untested";
        out.push(mk("inplace-domain", d.host, { status: d.tempCheck === "ok" ? "pass" : "fail", code, params: { app: i.name }, evidence: "hub-verified" }));
      }
  }
  return out;
}

/** The hosts a takeover would serve through Tugra's proxy: the domains of every app that is part of it (a left-out app's domains are not). Sorted, no duplicates. */
export const activeHosts = (state: Pick<RunTakeoverState, "items">): string[] => [...new Set(state.items.filter((i) => !i.skipped).flatMap((i) => i.domains.map((d) => d.host)))].sort();

/**
 * What a freshly planned takeover does that the owner's VERIFY approval never covered. The approval is bound to the takeover that was reviewed;
 * a retry after a put-back plans a new one, which is checked again the same way. Anything that would take a site away (an app left out that the owner
 * did not accept by name) or changes the set of domains served (compared with the hosts the reviewed takeover had) is a drift. The swap stops
 * Coolify's proxy, so a site that lost its place in the takeover would lose its address.
 */
export function planDrift(reviewedHosts: readonly string[], fresh: RunTakeoverState, acks: readonly string[], reviewedApps?: readonly string[]): { apps: string[]; hosts: string[]; added: string[] } {
  const apps = inPlaceSuite(fresh)
    .filter((c) => c.checkId === "inplace-app" && c.status === "fail" && !acks.includes(c.id))
    .map((c) => String((c.params as { app?: unknown } | undefined)?.app ?? c.subject));
  const now = new Set(activeHosts(fresh));
  const was = new Set(reviewedHosts);
  const hosts = [...new Set([...[...was].filter((h) => !now.has(h)), ...[...now].filter((h) => !was.has(h))])].sort();
  // an app the reviewed takeover did not have: the owner never read it, so it is said by name (an app with no domain is the case: old plans left it out)
  const had = reviewedApps ? new Set(reviewedApps) : null;
  const added = had ? fresh.items.filter((i) => !i.skipped && !had.has(i.itemRef)).map((i) => i.name) : [];
  return { apps, hosts, added };
}

/** The refs of the apps a takeover takes over (what a reviewed plan is remembered by). */
export const activeRefs = (state: Pick<RunTakeoverState, "items">): string[] => state.items.filter((i) => !i.skipped).map((i) => i.itemRef).sort();

/**
 * Hosts that fail their check through the proxy that now owns the box (`checkFailed`), hosts that have not passed it (`unverified`: failed or
 * still pending, which is what the freeze and the host deadline go by), and the domains that still wait for a new certificate.
 */
export function afterSwapFindings(state: RunTakeoverState): { checkFailed: string[]; unverified: string[]; noCert: string[] } {
  const checkFailed: string[] = [];
  const unverified: string[] = [];
  const noCert: string[] = [];
  for (const i of state.items) {
    if (i.skipped) continue;
    for (const d of i.domains) {
      if (d.finalCheck !== "ok") unverified.push(d.host);
      if (d.finalCheck === "failed") checkFailed.push(d.host);
      if (!certDone(d.cert)) noCert.push(d.host);
    }
  }
  return { checkFailed, unverified, noCert };
}
