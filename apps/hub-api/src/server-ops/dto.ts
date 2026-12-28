import { z } from "zod";
import { isValidCron } from "../common/cron";

// 5-field cron (minute hour day-of-month month day-of-week) — same shape the scheduled-tasks DTO accepts.
// The regex fixes the shape; `isValidCron` rejects out-of-range fields that would crash the scheduler.
const cleanupCron = z
  .string()
  .regex(/^\s*(\S+\s+){4}\S+\s*$/, "must be a 5-field cron expression")
  .refine(isValidCron, "cron expression is not valid (check the field ranges)");

export const CleanupConfigSchema = z.object({
  enabled: z.boolean(),
  intervalHours: z.number().int().min(1).max(24 * 30).optional(),
  // When set, the cron expression drives the schedule and overrides intervalHours; null clears it.
  cron: cleanupCron.nullable().optional(),
  // Extra trigger: a cleanup also runs when disk usage % reaches this (at most hourly), on top of the schedule; null clears it.
  thresholdPct: z.number().int().min(1).max(100).nullable().optional(),
  volumes: z.boolean().optional(),
  // true = the schedule and the disk trigger only prepare a preview and wait for a person to approve it; absent = unchanged.
  askFirst: z.boolean().optional(),
  // The server's own limits; null = the defaults (10 GB of build cache, 500 MB of journal); absent = unchanged.
  cacheKeepGb: z.number().int().min(1).max(500).nullable().optional(),
  journalKeepMb: z.number().int().min(50).max(20_000).nullable().optional(),
  // Rollback images each app keeps when it sets no number of its own; null = 5. At least 2: the running version and one to go back to.
  imagesKeep: z.number().int().min(2).max(20).nullable().optional(),
});
export type CleanupConfigInput = z.infer<typeof CleanupConfigSchema>;

/** Approve the waiting cleanup: the time of the preview the person saw. */
export const CleanupApproveSchema = z.object({ preparedAt: z.string().datetime() });
export type CleanupApproveInput = z.infer<typeof CleanupApproveSchema>;
/** Start a cleanup in the background; with `preparedAt` it is the approval of the preview the person saw. Volumes go only with it. */
export const CleanupStartSchema = z.object({ serverId: z.string().min(1), preparedAt: z.string().datetime().optional() });
export type CleanupStartInput = z.infer<typeof CleanupStartSchema>;

// Apply the same cleanup schedule to many servers at once (fleet bulk op).
export const CleanupConfigBulkSchema = CleanupConfigSchema.extend({
  serverIds: z.array(z.string().min(1)).min(1),
});
export type CleanupConfigBulkInput = z.infer<typeof CleanupConfigBulkSchema>;

// Check or apply OS package updates across many servers at once (fleet bulk op). Capped to keep a
// single request's fan-out bounded; each server is still role-gated per team (non-writable skipped).
export const FleetPatchSchema = z.object({
  serverIds: z.array(z.string().min(1)).min(1).max(100),
});
export type FleetPatchInput = z.infer<typeof FleetPatchSchema>;

// What an OS update run covers: everything (the container engine included: Docker restarts, so every app does) or
// everything EXCEPT the container engine (apps keep running). Omitted = "all", so existing API callers are unchanged.
export const PatchScopeSchema = z.enum(["all", "except-engine"]);
export const PatchApplySchema = z.object({
  scope: PatchScopeSchema.default("all"),
  // Reboot in the same window once the update succeeded, through the reboot flow (the server's exact name typed back).
  rebootAfter: z.object({ confirmName: z.string().min(1).max(200) }).strict().optional(),
});
export type PatchApplyInput = z.infer<typeof PatchApplySchema>;
// The single-server apply: the body is optional (older callers POST none).
export const PatchApplyBodySchema = PatchApplySchema.optional().transform((v): PatchApplyInput => v ?? { scope: "all" });
/** The owner's nightly update window: on or off, and the hour (0-23, the server's own time zone). `reboot`: restart the server when an
 *  update needs it; turning it on takes the server's name in `confirmName`, like a reboot asked for by hand. Left out = unchanged. */
export const PatchWindowSchema = z
  .object({ enabled: z.boolean(), hour: z.number().int().min(0).max(23), reboot: z.boolean().optional(), confirmName: z.string().min(1).max(200).optional() })
  .strict();
export type PatchWindowInput = z.infer<typeof PatchWindowSchema>;

/** One nightly window for many servers. Off needs no hour (each server keeps its own). The restart after an update takes each server's
 *  name, so it is not turned on here: a server that already allows it keeps that while the window is on. */
export const FleetPatchWindowSchema = FleetPatchSchema.extend({ enabled: z.boolean(), hour: z.number().int().min(0).max(23).optional() })
  .strict()
  .superRefine((v, ctx) => {
    if (v.enabled && v.hour === undefined) ctx.addIssue({ code: "custom", path: ["hour"], message: "hour is required to turn the window on" });
  });
export type FleetPatchWindowInput = z.infer<typeof FleetPatchWindowSchema>;

export const FleetPatchApplySchema = FleetPatchSchema.extend({ scope: PatchScopeSchema.default("all") });
export type FleetPatchApplyInput = z.infer<typeof FleetPatchApplySchema>;

// Fleet overview: one call returns the newest metrics sample per server (joined client-side with the
// server list). Mirrors the MetricsSample wire shape from @tugra/shared.
export const MetricsSampleSchema = z.object({
  ts: z.number(),
  cpu: z.number(),
  memUsed: z.number(),
  memTotal: z.number(),
  diskUsed: z.number(),
  diskTotal: z.number(),
  netRx: z.number(),
  netTx: z.number(),
  diskRead: z.number(),
  diskWrite: z.number(),
  load1: z.number().optional(),
  load5: z.number().optional(),
  load15: z.number().optional(),
  swapUsed: z.number().optional(),
  swapTotal: z.number().optional(),
  temp: z.number().optional(),
  sensors: z.record(z.string(), z.number()).optional(),
  gpus: z
    .array(z.object({ name: z.string(), util: z.number(), memUsed: z.number(), memTotal: z.number(), temp: z.number().optional(), power: z.number().optional() }))
    .optional(),
  battery: z.object({ percent: z.number(), state: z.string() }).nullable().optional(),
});
export const FleetLatestRowSchema = z.object({
  serverId: z.string(),
  sample: MetricsSampleSchema,
});

// Fleet sparkline source: each server's recent per-minute CPU / memory % (one batch call, bounded window).
export const FleetTrendRowSchema = z.object({
  serverId: z.string(),
  points: z.array(z.object({ ts: z.number(), cpu: z.number(), mem: z.number().nullable() })),
});

// Cross-fleet "hottest containers": the live containers across every visible server, ranked by CPU.
export const FleetHottestContainerSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  containerName: z.string(),
  label: z.string(),
  kind: z.enum(["app", "db", "system", "other"]),
  resourceId: z.string().optional(),
  service: z.string().optional(),
  project: z.string().optional(),
  environment: z.string().optional(),
  // What the row's icon needs, for an app or a database.
  icon: z.object({ updatedAt: z.string().nullable(), key: z.string().nullable(), imageKey: z.string().nullable(), brand: z.string().nullable(), favicon: z.string().nullable() }).optional(),
  cpu: z.number(),
  memUsed: z.number(),
  memTotal: z.number(),
  memPct: z.number(),
  netRx: z.number(),
  netTx: z.number(),
  blkRead: z.number(),
  blkWrite: z.number(),
});

// Lifecycle action on one container from the server's Containers tab. `remove` needs confirmName
// (type-to-confirm) and is only allowed on foreign containers (service-side guard).
export const ContainerActionSchema = z.object({
  container: z.string().min(1).max(128),
  action: z.enum(["start", "restart", "stop", "remove"]),
  confirmName: z.string().optional(),
});
export type ContainerActionInput = z.infer<typeof ContainerActionSchema>;

// Removing one Docker volume of a server (its data goes with it): the name twice, once typed.
export const VolumeRemoveSchema = z.object({
  volume: z.string().min(1).max(255),
  confirmName: z.string().max(255),
});
export type VolumeRemoveInput = z.infer<typeof VolumeRemoveSchema>;

export const VolumeListSchema = z.object({
  canRemove: z.boolean(),
  volumes: z.array(
    z.object({
      name: z.string(),
      driver: z.string(),
      createdAt: z.string().nullable(),
      kind: z.enum(["app", "db", "system", "leftover", "other"]),
      label: z.string().optional(),
      resourceId: z.string().optional(),
      project: z.string().optional(),
      device: z.string().optional(),
      usedBy: z.array(z.object({ name: z.string(), running: z.boolean() })),
      keep: z.enum(["used", "alias", "app", "db", "system", "stack", "swarm", "unsure"]).nullable(),
    }),
  ),
});
export const VolumeSizesSchema = z.object({ sizes: z.record(z.string(), z.number()) });

// The drain target format the agent ships to. "http" = Tugra's generic batch JSON; "loki" = Grafana Loki
// push API; "datadog" = Datadog logs intake (token is sent as DD-API-KEY, not a Bearer). The three NET types
// are non-HTTP transports: "syslog" (RFC 5424 over UDP/TCP/TLS), "gelf" (GELF 1.1 over UDP/TCP/TLS) and "fluentd"
// (Forward protocol over TCP/TLS); their `endpoint` is `host:port` and their per-transport `options` are required
// and validated per type in log-drains/log-drain-shape.ts. For loki/datadog the `endpoint` is that provider's URL.
// "cloudwatch" = Amazon CloudWatch Logs: `endpoint` is optional (the region's own, or a compatible service), `token` is
// the secret access key and `options` carries region, log group and access key id.
// "otlp" = OpenTelemetry OTLP/HTTP JSON logs (a collector's /v1/logs), one resource per container with its app id; the agent masks
// credentials in every line before it is sent.
export const LOG_DRAIN_TYPES = ["http", "loki", "datadog", "otlp", "syslog", "gelf", "fluentd", "cloudwatch"] as const;
export const HTTP_DRAIN_TYPES = ["http", "loki", "datadog", "otlp"] as const;
export const NET_DRAIN_TYPES = ["syslog", "gelf", "fluentd"] as const;
export type LogDrainType = (typeof LOG_DRAIN_TYPES)[number];

// Container filter: compose service names for an app drain, container-name globs for a server drain (the
// charset/semantics per scope are enforced in validateContainers).
const containersField = z.array(z.string().min(1).max(128)).max(32);

export const CreateLogDrainSchema = z.object({
  name: z.string().min(1),
  type: z.enum(LOG_DRAIN_TYPES).default("http"),
  // empty only for cloudwatch; every other type refuses it in validateDrainShape
  endpoint: z.string().max(2048).default(""),
  token: z.string().min(1).max(4096).optional(),
  // extra request headers of an HTTP drain; the values are secrets (see log-drains/log-drain-headers.ts)
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  containers: containersField.optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type CreateLogDrainInput = z.infer<typeof CreateLogDrainSchema>;

export const UpdateLogDrainSchema = z.object({
  name: z.string().min(1).optional(),
  type: z.enum(LOG_DRAIN_TYPES).optional(),
  // empty only for cloudwatch (back to the region's own), as on create
  endpoint: z.string().max(2048).optional(),
  token: z.string().min(1).max(4096).nullable().optional(),
  // omitted keeps the stored headers, null clears them; an empty value keeps that header's stored value
  headers: z.record(z.string(), z.string()).nullable().optional(),
  enabled: z.boolean().optional(),
  containers: containersField.optional(),
  options: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type UpdateLogDrainInput = z.infer<typeof UpdateLogDrainSchema>;

// App-scoped drains add the egress policy flag: `allowPrivate` lets the drain reach private/loopback ranges and
// needs servers:ops on the app's server team (an app writer alone can never point host egress at the LAN).
export const CreateAppLogDrainSchema = CreateLogDrainSchema.extend({ allowPrivate: z.boolean().optional() });
export type CreateAppLogDrainInput = z.infer<typeof CreateAppLogDrainSchema>;
export const UpdateAppLogDrainSchema = UpdateLogDrainSchema.extend({ allowPrivate: z.boolean().optional() });
export type UpdateAppLogDrainInput = z.infer<typeof UpdateAppLogDrainSchema>;

// Operator-authored Traefik dynamic-config file (Coolify "Proxy > Dynamic Configurations" parity). The name
// is a slug (lowercase alnum + `-`, no dots/slashes/extension) — the file on disk is `user-<name>.yml`, so it
// can never collide with a Tugra-managed file. Content is validated as parseable YAML in the service.
export const PROXY_DYNAMIC_NAME_RE = /^[a-z0-9][a-z0-9-]{0,48}$/;
export const ProxyDynamicNameSchema = z
  .string()
  .regex(PROXY_DYNAMIC_NAME_RE, "name must be a lowercase slug (a-z, 0-9, -), 1–49 chars, no extension");
export const SetProxyDynamicConfigSchema = z
  .object({ content: z.string().min(1).max(64_000) })
  .strict();
export type SetProxyDynamicConfigInput = z.infer<typeof SetProxyDynamicConfigSchema>;

/** POST /servers/:id/proxy/network/migrate: the server's exact name confirms a step that detaches every routed app for a few seconds. */
export const ProxyNetworkMigrateSchema = z.object({ confirm: z.string().min(1).max(200) }).strict();
export type ProxyNetworkMigrateInput = z.infer<typeof ProxyNetworkMigrateSchema>;

// Traffic Analytics (proxy access log) per-server toggle. The response says whether the proxy re-apply landed.
export const SetTrafficAnalyticsSchema = z.object({ enabled: z.boolean() }).strict();
export type SetTrafficAnalyticsInput = z.infer<typeof SetTrafficAnalyticsSchema>;
export const TrafficAnalyticsStateSchema = z.object({
  trafficAnalytics: z.boolean(),
  apply: z.enum(["applied", "deferred", "failed", "not-in-pool", "cluster-shared"]),
  applyError: z.string().nullable(),
});

// ── Reboot server ────────────────────────────────────────────────────────────────────────────────────────────────────
// A reboot needs a person's consent. `confirmName` must equal the server's name (typed confirmation, checked in the service);
// `at` is an ISO instant (UTC or with an offset), 1 minute to 7 days ahead (checked in the service, against its clock).
export const RebootRequestSchema = z
  .object({
    mode: z.enum(["now", "scheduled"]),
    at: z.string().datetime({ offset: true }).optional(),
    confirmName: z.string().min(1).max(200),
  })
  .strict()
  .refine((b) => (b.mode === "scheduled") === (b.at !== undefined), { message: "`at` is required for a scheduled reboot and not allowed for an immediate one", path: ["at"] });
export type RebootRequestInput = z.infer<typeof RebootRequestSchema>;

const RebootStateEnum = z.enum(["SCHEDULED", "STARTING", "REBOOTING", "WAITING_AGENT", "VERIFYING", "DONE"]);
const RebootResultEnum = z.enum(["ok", "degraded", "failed", "cancelled"]);

export const RebootReportSchema = z.object({
  version: z.literal(1),
  checkedAt: z.string(),
  rebooted: z.boolean(),
  docker: z.enum(["active", "inactive", "unknown"]),
  containers: z.array(
    z.object({
      name: z.string(),
      image: z.string(),
      restartPolicy: z.string(),
      hadHealthcheck: z.boolean(),
      verdict: z.enum(["ok", "missing", "unhealthy", "pending", "skipped"]),
      detail: z.string().optional(),
    }),
  ),
  domains: z.array(z.object({ host: z.string(), verdict: z.enum(["ok", "not_answering", "not_answering_before", "pending", "unverified"]), status: z.number().nullable() })),
  domainsNote: z.enum(["skipped_no_host_port", "probe_unavailable"]).optional(),
  rebootRequired: z.enum(["cleared", "still_set", "unknown"]),
  reason: z.string().optional(),
  summary: z.object({ containersOk: z.number(), containersExpected: z.number(), domainsOk: z.number(), domainsExpected: z.number() }),
});

export const RebootViewSchema = z.object({
  id: z.string(),
  serverId: z.string(),
  mode: z.enum(["now", "scheduled"]),
  state: RebootStateEnum,
  result: RebootResultEnum.nullable(),
  requestedBy: z.string(),
  scheduledAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  agentBackAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  createdAt: z.string(),
  /** What was expected back (counts only; the per-item results are in `report`). */
  snapshot: z.object({ containers: z.number(), domains: z.number(), hostsHub: z.boolean() }).nullable(),
  report: RebootReportSchema.nullable(),
});
export type RebootView = z.infer<typeof RebootViewSchema>;

export const RebootStatusSchema = z.object({
  /** The live reboot (scheduled or in progress), if any. */
  active: RebootViewSchema.nullable(),
  /** The most recent finished one, with its verification report. */
  last: RebootViewSchema.nullable(),
});

/** Why the trial cannot be started on this server; null when it can. */
export const SSH_KEX_BLOCKERS = ["no_sshd", "no_systemd", "no_include", "unsupported", "tugra_sftp"] as const;
export const SshKexViewSchema = z.object({
  /** off: sshd offers classical key exchanges too; native: it already offers only hybrid ones, without Tugra; trial / on: Tugra's setting. */
  state: z.enum(["off", "native", "trial", "on"]),
  /** The server's OpenSSH, e.g. "OpenSSH 9.6p1". */
  version: z.string().nullable(),
  /** The post-quantum hybrid key exchanges that stay (or are all that is offered). */
  keeps: z.array(z.string()),
  /** What sshd offers now and would stop offering. */
  drops: z.array(z.string()),
  /** When a trial ends by itself; null outside a trial, or when the server's timer is gone (it restarted meanwhile). */
  trialEndsAt: z.string().nullable(),
  blocker: z.enum(SSH_KEX_BLOCKERS).nullable(),
  /** Who logged in over SSH in the last 30 days, as far as the server's journal goes; null when it cannot be read. */
  logins: z.array(z.object({ user: z.string(), address: z.string(), count: z.number() })).nullable(),
  /** Tugra's own SFTP backup destinations on this server's sshd (they would stop working): names of this team's (they block a trial), how
   * many of other teams (a warning), and how many whose host name could not be looked up. */
  sftpDestinations: z.object({ names: z.array(z.string()), others: z.number(), unknown: z.number() }),
});
export type SshKexView = z.infer<typeof SshKexViewSchema>;

export const CRYPTO_INVENTORY_ITEMS = ["ssh_kex", "ssh_host_key_algorithms", "ssh_ciphers", "ssh_macs", "ssh_host_key", "proxy_certificate", "agent_identity"] as const;
export const CryptoInventorySchema = z.object({
  /** Whether the server has an OpenSSH server at all. */
  sshd: z.boolean(),
  /** The proxy's ACME store: `none` when there is no certificate in it (or no store). */
  proxyCertificates: z.enum(["read", "none", "unreadable"]),
  /** One line per thing and status; `names` empty: it could not be read. `bits` and `count` only for keys and certificates. */
  lines: z.array(
    z.object({
      item: z.enum(CRYPTO_INVENTORY_ITEMS),
      names: z.array(z.string()),
      bits: z.number().nullable(),
      count: z.number().nullable(),
      status: z.enum(["pq_hybrid", "classical", "unknown"]),
    }),
  ),
});
export type CryptoInventory = z.infer<typeof CryptoInventorySchema>;

export const RebootPreviewSchema = z.object({
  /** Containers running now that a reboot briefly takes down. */
  containers: z.number(),
  /** Routed hostnames (RUNNING apps) that are briefly unavailable. */
  domains: z.number(),
  /** The Tugra hub itself runs on this server: the panel goes away for 1-3 minutes. */
  hostsHub: z.boolean(),
  agentOnline: z.boolean(),
});
