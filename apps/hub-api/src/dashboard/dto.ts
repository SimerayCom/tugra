import { z } from "zod";
import { HubHealthWarningSchema } from "../hub-health/dto";

export const DiskForecastRowSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  usedPct: z.number(),
  freeBytes: z.number(),
  growthBytesPerDay: z.number().nullable(),
  /** null = not filling up / not enough history; 0 = already full. */
  daysToFull: z.number().nullable(),
});

export const BackupDigestRowSchema = z.object({
  id: z.string(),
  kind: z.enum(["database", "volume"]),
  resourceId: z.string(),
  resourceName: z.string(),
  status: z.enum(["PENDING", "RUNNING", "SUCCESS", "FAILED"]),
  createdAt: z.string(),
  sizeBytes: z.number().nullable(),
});

export const DeployDigestRowSchema = z.object({
  id: z.string(),
  appId: z.string(),
  appName: z.string(),
  status: z.enum(["QUEUED", "RUNNING", "SUCCESS", "FAILED", "CANCELLED"]),
  trigger: z.string().nullable(),
  createdAt: z.string(),
  durationMs: z.number().nullable(),
});

export const DashboardInsightsSchema = z.object({
  diskForecast: z.array(DiskForecastRowSchema),
  backups: z.object({
    windowDays: z.number(),
    ok: z.number(),
    failed: z.number(),
    running: z.number(),
    recent: z.array(BackupDigestRowSchema),
  }),
  deploys: z.array(DeployDigestRowSchema),
});
export type DashboardInsights = z.infer<typeof DashboardInsightsSchema>;

/** What can need attention, worst first: the order of the list. */
export const ATTENTION_SEVERITY = {
  server_offline: "down",
  monitor_down: "down",
  ping_missed: "down",
  deploy_failed: "failed",
  restore_test_failed: "failed",
  update_failed: "failed",
  certificate_error: "failed",
  disk_filling: "at_risk",
  no_backup_schedule: "at_risk",
  backup_overdue: "at_risk",
  exposed_service: "at_risk",
  hub_health: "at_risk",
  certificate_expiring: "heads_up",
  app_stopping: "heads_up",
} as const;
export type AttentionKind = keyof typeof ATTENTION_SEVERITY;
export const ATTENTION_KINDS = Object.keys(ATTENTION_SEVERITY) as [AttentionKind, ...AttentionKind[]];
export const ATTENTION_SEVERITIES = ["down", "failed", "at_risk", "heads_up"] as const;
/** Where the lines come from. One that cannot be read is named in the answer, never left out in silence. */
export const ATTENTION_SOURCES = ["servers", "monitors", "pings", "deploys", "backups", "updates", "certificates", "disks", "hub", "apps"] as const;
export type AttentionSource = (typeof ATTENTION_SOURCES)[number];

export const AttentionItemSchema = z.object({
  /** Names the problem and its occurrence; what a snooze is kept for. */
  key: z.string(),
  kind: z.enum(ATTENTION_KINDS),
  /** The server, monitor, database or app it is about; the update for `update_failed`. */
  id: z.string(),
  name: z.string(),
  since: z.string().nullable(),
  /** Whether the caller's role can do something about it. */
  canAct: z.boolean(),
  /** The deployment, restore test or app setting it is about. */
  ref: z.string().optional(),
  /** Days until the disk is full or the certificate ends; 0 = now. */
  days: z.number().optional(),
  usedPct: z.number().optional(),
  /** Exposed services. */
  count: z.number().int().optional(),
  /** `update_failed`: `failed`, `rolled_back` or `recovery`. `ping_missed`: `failed` when the job itself said so. `monitor_down`: `limit` for a measured value over its limit. */
  outcome: z.string().optional(),
  warning: HubHealthWarningSchema.optional(),
  /** Set on a snoozed line. */
  until: z.string().optional(),
});
export type AttentionItem = z.infer<typeof AttentionItemSchema>;

/** GET /dashboard/attention. */
export const AttentionSchema = z.object({
  /** One line each; three or more of a kind share one. */
  rows: z.array(z.object({ kind: z.enum(ATTENTION_KINDS), severity: z.enum(ATTENTION_SEVERITIES), total: z.number().int(), items: z.array(AttentionItemSchema) })),
  /** Problems, not lines. */
  counts: z.object({ down: z.number().int(), failed: z.number().int(), at_risk: z.number().int(), heads_up: z.number().int() }),
  snoozed: z.array(AttentionItemSchema),
  unread: z.array(z.enum(ATTENTION_SOURCES)),
});
export type Attention = z.infer<typeof AttentionSchema>;

/** The most lines one answer carries per kind, and so the most one snooze can name. */
export const ATTENTION_MAX = 500;
export const AttentionSnoozeSchema = z.object({
  keys: z.array(z.string().max(400).regex(/^[a-z_]+:\S+$/)).min(1).max(ATTENTION_MAX),
  /** 0 = show it again now. */
  days: z.union([z.literal(0), z.literal(1), z.literal(7)]),
});
export type AttentionSnoozeInput = z.infer<typeof AttentionSnoozeSchema>;
