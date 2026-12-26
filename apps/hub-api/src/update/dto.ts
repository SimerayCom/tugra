import { z } from "zod";
import { CutRestoresSchema, InFlightItemSchema } from "../in-flight/in-flight.dto";
import { STOP_SETTINGS, UNREAD_WHY } from "./next-deploy-dto";

/**
 * The owner-facing update status returned by GET /instance/update. `latest`/`changelogUrl` are null until
 * the first successful signed check populates the cache. `updateAvailable` is computed from the RUNNING
 * build, so a stale/older manifest can never report an update (downgrade guard).
 */
/** A signed operator notice surfaced to the owner (plain text + optional https link). Null when none/expired. */
export const UpdateNoticeViewSchema = z.object({
  id: z.string(),
  message: z.string(),
  severity: z.enum(["info", "warning", "critical"]),
  url: z.string().nullable(),
});
export type UpdateNoticeView = z.infer<typeof UpdateNoticeViewSchema>;

export const UpdateStatusViewSchema = z.object({
  current: z.string(),
  latest: z.string().nullable(),
  channel: z.string(),
  // "auto" = the owner never pinned a channel (updateChannel NULL): `channel` was derived from the running build.
  channelSource: z.enum(["auto", "explicit"]),
  updateAvailable: z.boolean(),
  changelogUrl: z.string().nullable(),
  autoUpdate: z.boolean(),
  /** The agents' own switch for the automatic rollout; null = they follow autoUpdate. */
  agentAutoUpdate: z.boolean().nullable(),
  notice: UpdateNoticeViewSchema.nullable(),
  // false when TUGRA_UPDATE_CHECKS=0 or the manifest URL/key pair is unconfigured.
  checksEnabled: z.boolean(),
  checkIntervalMin: z.number().int().positive(),
  // ISO 8601 of the last SUCCESSFUL signed check (null = never) and the short reason the latest attempt failed.
  lastCheckedAt: z.string().nullable(),
  lastCheckError: z.string().nullable(),
});
export type UpdateStatusView = z.infer<typeof UpdateStatusViewSchema>;

/**
 * The update helper (`tugra-updater` sidecar) as the hub last saw it, via the local agent. `behind` = it runs an older
 * release than this hub: the hub then refreshes it by itself (see StackConvergeService), and the owner can start the same
 * refresh from the panel. `state`: unknown (never probed / no sidecar), current, behind (waiting: the next automatic pass,
 * or a precondition named by `reason`), refreshing (an attempt is running; `step` says which part), or failed (the last
 * attempt did not bring the release: `reason` + `detail` say why, `attempts`/`maxAttempts` how often it was tried, and
 * `nextAttemptAt` when the hub tries again - null once it gave up, which only a manual refresh goes on from).
 * `reason` is a machine code (the panel words it); `detail` is the last thing the failing command printed, plain text.
 */
export const UpdaterViewSchema = z.object({
  version: z.string().nullable(),
  behind: z.boolean(),
  state: z.enum(["unknown", "current", "behind", "refreshing", "failed"]),
  checkedAt: z.string().nullable(),
  /** While refreshing: preparing = pulling the image and applying the release's files; restarting = the helper container is being replaced. */
  step: z.enum(["preparing", "restarting"]).nullable(),
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  reason: z.string().nullable(),
  detail: z.string().nullable(),
  startedAt: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
});
export type UpdaterView = z.infer<typeof UpdaterViewSchema>;

/**
 * Result of POST /instance/update/updater/refresh. `started` = a refresh is running (poll GET /instance/update);
 * `in-progress` = one already is; `current` = the helper already runs this hub's release; `unavailable` = it cannot start
 * (`updater.reason` says why: checks off, no local agent, agent offline, no deploy capability, an update running).
 */
export const UpdaterRefreshResultSchema = z.object({
  status: z.enum(["started", "in-progress", "current", "unavailable"]),
  updater: UpdaterViewSchema,
});
export type UpdaterRefreshResult = z.infer<typeof UpdaterRefreshResultSchema>;

/**
 * A half-finished update the update helper found: the install's .env names `envVersion` but the running hub/web are still
 * on `runningVersion` (an older updater wrote .env before pulling, then the pull failed - typically a full disk). The panel
 * then offers "Finish update"; the next update resumes it (or puts .env back to the running release when the target cannot
 * be pulled). Null when none, or when the running hub is already on that version.
 */
export const HalfUpdateViewSchema = z.object({ envVersion: z.string(), runningVersion: z.string() });
export type HalfUpdateView = z.infer<typeof HalfUpdateViewSchema>;

/** GET/PATCH /instance/update + POST /instance/update/check: the status plus the update helper's own version. */
/**
 * Why an automatic update did not start: work that an update would cut off is in flight. `since` is when the hub first held it
 * (ISO); `items` is what it saw on the latest tick. Cleared by the first tick that finds nothing in flight.
 */
export const UpdateHoldViewSchema = z.object({ since: z.string(), checkedAt: z.string(), items: z.array(InFlightItemSchema) });
export type UpdateHoldView = z.infer<typeof UpdateHoldViewSchema>;

/** `ended`: `expired`, or the status the update answered with (see UpdateApplyResult). */
export const UpdateWaitViewSchema = z.object({ target: z.string(), since: z.string(), until: z.string(), ended: z.string().nullable() });
export type UpdateWaitView = z.infer<typeof UpdateWaitViewSchema>;

export const UPDATE_STEPS = ["snapshot", "pull", "recreate"] as const;
export type UpdateStep = (typeof UPDATE_STEPS)[number];
/** `rolled_back`: the previous release was put back and is healthy. `failed`: nothing was changed. `recovery`: steps are needed by hand. */
export const UPDATE_RUN_STATUSES = ["running", "succeeded", "rolled_back", "failed", "recovery"] as const;
export const UpdateRunBriefSchema = z.object({
  id: z.string(), from: z.string(), to: z.string(), status: z.enum(UPDATE_RUN_STATUSES), startedAt: z.string(), finishedAt: z.string().nullable(),
});
export type UpdateRunBrief = z.infer<typeof UpdateRunBriefSchema>;

/** The apps a release refuses at their next deploy. The running version of each stays up. */
export const AffectedAppsSchema = z.object({
  /** How many apps were looked at. */
  total: z.number().int().nonnegative(),
  /** Apps left out of the lists below because there were too many. */
  more: z.number().int().nonnegative(),
  stopping: z.array(
    z.object({ appId: z.string(), name: z.string(), server: z.string(), setting: z.enum(STOP_SETTINGS), reason: z.string(), fix: z.string().nullable(), already: z.boolean() }),
  ),
  /** Apps that cannot be judged from what the hub stores, and why. */
  unread: z.array(z.object({ appId: z.string(), name: z.string(), server: z.string(), why: z.enum(UNREAD_WHY) })),
});
export type AffectedApps = z.infer<typeof AffectedAppsSchema>;

/** Why the affected apps are not known. */
export const UNCHECKED_REASONS = ["no_local_agent", "agent_offline", "no_capability", "no_digest", "disk", "no_hub_container", "pull_failed", "wrong_image", "no_check_in_release", "too_slow", "run_failed"] as const;
export type UncheckedReason = (typeof UNCHECKED_REASONS)[number];

/** GET /instance/update/preflight: everything the owner should know before the update. POST to the same path starts the check of the apps. */
export const UpdatePreflightViewSchema = z.object({
  status: z.enum(["ready", "up-to-date", "needs-intermediate", "unconfigured", "error"]),
  current: z.string(),
  target: z.string().nullable(),
  publishedAt: z.string().nullable(),
  changelogUrl: z.string().nullable(),
  /** `none`: not asked yet. `unchecked`: it was tried and `reason` says why there is no answer. */
  check: z.object({
    state: z.enum(["none", "running", "checked", "unchecked"]),
    startedAt: z.string().nullable(),
    checkedAt: z.string().nullable(),
    reason: z.enum(UNCHECKED_REASONS).nullable(),
  }),
  /** Only when `check.state` is `checked`. */
  apps: AffectedAppsSchema.nullable(),
  /** Measured by the check with the update helper's own rule. `off`: switched off in the install's settings. */
  disk: z.object({ state: z.enum(["ok", "short", "off", "unknown"]), needBytes: z.number().nullable(), haveBytes: z.number().nullable(), path: z.string().nullable() }),
  agents: z.object({ total: z.number().int(), offline: z.array(z.object({ id: z.string(), name: z.string(), lastSeenAt: z.string().nullable() })) }),
  /** What an update would interrupt; null when it could not be read. */
  inFlight: z.array(InFlightItemSchema).nullable(),
  /** The copy an update takes by itself, on the hub's disk. `on` null: not known. */
  snapshot: z.object({
    on: z.boolean().nullable(),
    dir: z.string().nullable(),
    last: z.object({ path: z.string(), bytes: z.number().nullable(), at: z.string().nullable() }).nullable(),
    checkout: z.string().nullable(),
  }),
  /** The hub's scheduled backup, a different copy. `lastTestAt` is the last successful restore test of IT, not of the update's copy. */
  scheduled: z.object({ enabled: z.boolean(), destination: z.string().nullable(), offServer: z.boolean(), lastBackupAt: z.string().nullable(), lastTestAt: z.string().nullable() }),
});
export type UpdatePreflightView = z.infer<typeof UpdatePreflightViewSchema>;

/** GET /instance/update/runs/:id: one update, while it runs and long after. */
export const UpdateRunViewSchema = UpdateRunBriefSchema.extend({
  /** The release that runs now. */
  current: z.string(),
  auto: z.boolean(),
  phase: z.enum(["queued", "pulling", "recreating"]).nullable(),
  /** Empty when the update helper was of a release that did not report them. */
  steps: z.array(z.object({ step: z.enum(UPDATE_STEPS), at: z.string(), durationMs: z.number().nullable() })),
  code: z.string().nullable(),
  error: z.string().nullable(),
  needBytes: z.number().nullable(),
  haveBytes: z.number().nullable(),
  /** The install's folder on the server; null when it is not known (paths then start inside it). */
  checkout: z.string().nullable(),
  /** The copy taken before anything changed; the settings file is next to it with the ending `.env`. */
  snapshot: z.string().nullable(),
  /** Where the replaced compose file and scripts were kept. */
  files: z.string().nullable(),
  recovery: z.object({ version: z.string(), hubDigest: z.string(), webDigest: z.string(), pins: z.boolean(), filesDir: z.string().nullable() }).nullable(),
  checkedBefore: z.boolean(),
  apps: AffectedAppsSchema.nullable(),
  /** The work the owner chose to update through. */
  interrupted: z.array(z.string()),
  notes: z.string().nullable(),
  changelogUrl: z.string().nullable(),
  /** Agents that still run another release; only on the newest successful update. */
  agentsBehind: z.number().int().nullable(),
});
export type UpdateRunView = z.infer<typeof UpdateRunViewSchema>;

export const OwnerUpdateStatusViewSchema = UpdateStatusViewSchema.extend({
  updater: UpdaterViewSchema,
  halfUpdate: HalfUpdateViewSchema.nullable(),
  /** What is running on the hub right now that an update would interrupt (live, every read). Empty when nothing is. */
  inFlight: z.array(InFlightItemSchema),
  /** Set while an automatic update is being held back by `inFlight`; null otherwise. */
  hold: UpdateHoldViewSchema.nullable(),
  /** "Update when idle" was asked for (`ended` null: still waiting; else why it is over without an update). */
  waiting: UpdateWaitViewSchema.nullable(),
  /** The newest update this hub started; its report is GET /instance/update/runs/:id. */
  lastRun: UpdateRunBriefSchema.nullable(),
});
export type OwnerUpdateStatusView = z.infer<typeof OwnerUpdateStatusViewSchema>;

/**
 * The member-facing slice of the update status (GET /instance/version): what every signed-in user may see
 * so the shell can show the running version under the logo and an "update available" hint. No preferences
 * (channel policy, auto-update, notice, changelog link) — those stay owner-only.
 */
export const MemberVersionViewSchema = UpdateStatusViewSchema.pick({ current: true, channel: true, latest: true, updateAvailable: true });
export type MemberVersionView = z.infer<typeof MemberVersionViewSchema>;

/**
 * Result of POST /instance/update (starting the updater). `started` = the update was queued for the sidecar;
 * the terminal states report why nothing was started (never a downgrade, nothing newer, an update already
 * running, the check unconfigured/failed, an auto-check declining a non-patch bump, or `held`: a migration, takeover, cutover,
 * move or transfer is running and `force` was not given).
 */
/**
 * Body of POST /instance/update. `force` updates even while a migration, takeover, cutover, move or transfer is running (the run may then
 * need to be resumed or rolled back). A running restore is cut off only when its id is in `cutRestores`. The route is instance-owner only; the
 * override is audited with the list it went over.
 */
export const ApplyUpdateInputSchema = z
  .object({
    force: z.boolean().optional(),
    /** With `force`: the ids of the running restores (from `inFlight`) to cut off. One that is not named holds the update. */
    cutRestores: CutRestoresSchema,
    /** Start as soon as nothing is running (at once when nothing is); taken back with DELETE /instance/update/wait. */
    whenIdle: z.boolean().optional(),
    /** The release that was reviewed. When another one is the newest by now, nothing starts: the answer is `superseded`. */
    target: z.string().max(64).optional(),
  })
  .refine((b) => !(b.force && b.whenIdle), "force and whenIdle exclude each other");
export type ApplyUpdateInput = z.infer<typeof ApplyUpdateInputSchema>;

export const UpdateApplyResultSchema = z.object({
  status: z.enum(["started", "up-to-date", "in-progress", "unconfigured", "error", "notify-only", "needs-intermediate", "held", "updater-not-ready", "superseded", "waiting"]),
  targetVersion: z.string().nullable(),
  /** `started`: the record of this update. */
  runId: z.string().optional(),
  /** `held`: the work that is in flight (the manual route answers 409 `migration-active` with it). */
  inFlight: z.array(InFlightItemSchema).optional(),
  /** `started` with `force`: the in-flight work the owner chose to update through. */
  overridden: z.array(InFlightItemSchema).optional(),
});
export type UpdateApplyResult = z.infer<typeof UpdateApplyResultSchema>;

/**
 * Live update progress (GET /instance/update/stream, from the Redis status the sidecar writes). `error` is the human cause of
 * a failure (never empty on `failed`); `code` is its machine kind, `disk_space` today (the disk preflight refused, or the disk
 * filled up while pulling), with the measured `needBytes` / `haveBytes` and the `path` they were measured on when known.
 */
export const UpdateProgressSchema = z.object({
  phase: z.enum(["idle", "queued", "pulling", "recreating", "done", "failed", "recovery_required"]),
  targetVersion: z.string().nullable(),
  error: z.string().nullable(),
  code: z.string().nullable(),
  needBytes: z.number().nullable(),
  haveBytes: z.number().nullable(),
  path: z.string().nullable(),
});
export type UpdateProgress = z.infer<typeof UpdateProgressSchema>;
