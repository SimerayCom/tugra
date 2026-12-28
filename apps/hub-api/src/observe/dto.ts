import { z } from "zod";
import { LOG_LEVELS } from "./otlp";

export const RETENTION_MAX_DAYS = 90;
const retentionDays = z.number().int().min(1).max(RETENTION_MAX_DAYS);
const maxMb = z.number().int().min(50).max(102_400);
/** Limits a clean-up may delete by. A row that says anything else is broken, and nothing is deleted because of it. */
export const LimitsSchema = z.object({ retentionDays, maxMb });
export type Limits = z.infer<typeof LimitsSchema>;
export const UpdateObserveSchema = z.object({
  enabled: z.boolean(),
  destinationId: z.string().min(1).max(64).optional().describe("an S3 destination of the team; left out, the one in use stays"),
  retentionDays: retentionDays.default(7),
  maxMb: maxMb.default(500).describe("the oldest data goes first when an app has more"),
});
export type UpdateObserveInput = z.infer<typeof UpdateObserveSchema>;

export const STORE_WAITS = ["unavailable", "refused", "old_destination"] as const;
export type StoreWait = (typeof STORE_WAITS)[number];

export const ObserveViewSchema = z.object({
  enabled: z.boolean(),
  /** It was turned on at least once; data may still be there. */
  configured: z.boolean(),
  destinationId: z.string().nullable(),
  destinationName: z.string().nullable(),
  retentionDays: z.number(),
  maxMb: z.number(),
  /** Null when the hub's public address is not set: an app could not reach it. */
  endpoint: z.string().nullable(),
  storedBytes: z.number(),
  oldestAt: z.string().nullable(),
  lastAt: z.string().nullable(),
  error: z.string().nullable(),
  /**
   * Data of the app is there and is left alone, neither deleted nor added to, until somebody saves the settings: they are missing
   * (`no_settings`), or their days or size cannot be right (`bad_limits`).
   */
  onHold: z.enum(["no_settings", "bad_limits"]).nullable(),
  /**
   * Data waits for its store, and the next try is at `at`: it could not be reached or asked to wait (`unavailable`), it does not accept the
   * data until something is changed (`refused`), or the store used before has to say first whether it has the data (`old_destination`).
   */
  retry: z.object({ why: z.enum(STORE_WAITS), at: z.string() }).nullable(),
});
export type ObserveView = z.infer<typeof ObserveViewSchema>;

export const ObserveEnvSchema = z.object({ env: z.record(z.string(), z.string()) });

/** `partial`: only the newest part of the window was read; `since` says from when. */
const read = { partial: z.boolean(), since: z.number() };

export const TraceListSchema = z.object({
  traces: z.array(z.object({ id: z.string(), name: z.string(), service: z.string(), at: z.number(), ms: z.number(), spans: z.number(), errors: z.number() })),
  count: z.number(),
  failed: z.number(),
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  ...read,
});
export type TraceList = z.infer<typeof TraceListSchema>;

const attributes = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export const TraceDetailSchema = z.object({
  id: z.string(),
  spans: z.array(
    z.object({
      id: z.string(),
      parent: z.string().nullable(),
      name: z.string(),
      service: z.string(),
      kind: z.number(),
      at: z.number(),
      ms: z.number(),
      error: z.boolean(),
      message: z.string(),
      attributes,
      events: z.array(z.object({ at: z.number(), name: z.string(), attributes })),
    }),
  ),
  ...read,
});
export type TraceDetail = z.infer<typeof TraceDetailSchema>;

export const ObserveLogsSchema = z.object({
  lines: z.array(z.object({ at: z.number(), service: z.string(), level: z.enum(LOG_LEVELS as [string, ...string[]]), message: z.string(), trace: z.string().nullable(), attributes })),
  ...read,
});
export type ObserveLogs = z.infer<typeof ObserveLogsSchema>;

export const ObserveMetricsSchema = z.object({
  names: z.array(z.object({ name: z.string(), unit: z.string(), kind: z.enum(["gauge", "counter", "total", "distribution"]) })),
  metric: z
    .object({
      name: z.string(),
      unit: z.string(),
      shows: z.enum(["average", "perSecond", "total"]),
      times: z.array(z.number()),
      series: z.array(z.object({ service: z.string(), values: z.array(z.number().nullable()) })),
    })
    .nullable(),
  ...read,
});
export type ObserveMetrics = z.infer<typeof ObserveMetricsSchema>;
