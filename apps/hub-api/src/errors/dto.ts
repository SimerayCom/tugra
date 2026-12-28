import { z } from "zod";
import { REASONS } from "./alerts/alerts";
import { CONNECTOR_ERRORS } from "./connector";
import { KINDS } from "./core/sample";
import { STATUSES } from "./core/state";
import { SOURCE_STATES } from "./ledger";

const allowedKeys = z
  .array(z.string().regex(/^[\w.:-]{1,100}$/, "a name has letters, digits, dots, colons and dashes"))
  .max(32)
  .describe("names of the values the app attaches to an error that may be kept; none by default, because they often say who had the error");
const retentionDays = z.number().int().min(1).max(90).describe("how long examples of an error are kept; groups and their numbers stay 13 months");

const escalation = z
  .array(z.object({ channelId: z.string().min(1).max(64), afterMin: z.number().int().min(1).max(7 * 24 * 60) }))
  .max(5)
  .refine((l) => new Set(l.map((s) => s.channelId)).size === l.length, "a channel can only be listed once")
  .describe("who else is told while nobody takes an error: each channel once, `afterMin` minutes after the first alert");

export const CreateErrorSourceSchema = z.object({
  teamId: z.string().min(1).max(64),
  kind: z.string().min(1).max(40).describe("the service: crashlytics"),
  name: z.string().trim().min(1).max(100),
  app: z.string().trim().min(1).max(200).describe("the app at the service; for crashlytics its Firebase app id, 1:1234567890:android:0a1b2c3d4e5f"),
  key: z.string().min(1).max(20_000).describe("what signs in there, read-only if possible; for crashlytics the JSON key file of a service account. Stored encrypted and never shown again"),
  allowedKeys: allowedKeys.default([]),
  retentionDays: retentionDays.default(30),
});
export type CreateErrorSourceInput = z.infer<typeof CreateErrorSourceSchema>;

export const UpdateErrorSourceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  key: z.string().min(1).max(20_000).optional().describe("replaces the one in use"),
  enabled: z.boolean().optional(),
  allowedKeys: allowedKeys.optional(),
  retentionDays: retentionDays.optional(),
  alertOn: z.array(z.enum(REASONS)).max(REASONS.length).optional().describe("what is announced: a new error, one that came back after it was resolved, one that happens much more often than usual"),
  escalation: escalation.optional(),
});
export type UpdateErrorSourceInput = z.infer<typeof UpdateErrorSourceSchema>;

export const ErrorSourceSchema = z.object({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  teamId: z.string().nullable(),
  appId: z.string().nullable(),
  app: z.string().nullable(),
  enabled: z.boolean(),
  allowedKeys: z.array(z.string()),
  retentionDays: z.number(),
  state: z.enum(SOURCE_STATES),
  failure: z.enum(CONNECTOR_ERRORS).nullable(),
  lastEventAt: z.string().nullable(),
  syncedAt: z.string().nullable(),
  nextAt: z.string().nullable(),
  /** Errors that were not kept because a limit was reached. */
  dropped: z.number(),
  open: z.number(),
  alertOn: z.array(z.enum(REASONS)),
  escalation: z.array(z.object({ channelId: z.string(), afterMin: z.number() })),
  createdAt: z.string(),
});
export type ErrorSourceView = z.infer<typeof ErrorSourceSchema>;
export const ErrorSourceListSchema = z.array(ErrorSourceSchema);

export const ForgetPersonSchema = z.object({ person: z.string().trim().min(1).max(300).describe("the id of the person as the app gave it to the source") });
export type ForgetPersonInput = z.infer<typeof ForgetPersonSchema>;
export const ForgetPersonResultSchema = z.object({ removed: z.number() });

export const UpdateErrorGroupSchema = z.object({
  status: z.enum(STATUSES),
  release: z.string().trim().min(1).max(100).optional().describe("with `resolved`: the release that has the fix. An error from an older one does not open the group again"),
});
export type UpdateErrorGroupInput = z.infer<typeof UpdateErrorGroupSchema>;

const deployment = z.object({ commit: z.string(), deploymentId: z.string().nullable(), at: z.string().nullable() }).nullable();
const group = {
  id: z.string(),
  sourceId: z.string(),
  sourceName: z.string(),
  appId: z.string().nullable(),
  kind: z.enum(KINDS),
  service: z.string(),
  title: z.string(),
  detail: z.string(),
  culprit: z.string(),
  status: z.enum(STATUSES),
  count: z.number(),
  firstAt: z.string(),
  lastAt: z.string(),
  firstRelease: z.string().nullable(),
  lastRelease: z.string().nullable(),
  /** When it came back after it was resolved. */
  returnedAt: z.string().nullable(),
  /** When somebody took it. */
  acknowledgedAt: z.string().nullable(),
  /** How many on each of the last 14 days, today last. */
  trend: z.array(z.number()),
};
export const ErrorGroupListSchema = z.object({ groups: z.array(z.object(group)), next: z.string().nullable().describe("pass it as `after` for the next page") });
export type ErrorGroupList = z.infer<typeof ErrorGroupListSchema>;

const frame = z.object({ fn: z.string(), file: z.string(), line: z.number().optional(), app: z.boolean() });
const sample = z.object({
  at: z.number(),
  kind: z.enum(KINDS),
  release: z.string().nullable(),
  commit: z.string().nullable(),
  thrown: z.array(z.object({ type: z.string(), message: z.string(), frames: z.array(frame) })),
  context: z.record(z.string(), z.string()),
  keys: z.record(z.string(), z.string()),
  steps: z.array(z.object({ at: z.number(), name: z.string() })),
  person: z.string().nullable(),
  trace: z.string().nullable(),
});
export const ErrorGroupDetailSchema = z.object({
  ...group,
  resolvedAt: z.string().nullable(),
  resolvedIn: z.string().nullable(),
  link: z.string().nullable(),
  /** What people were told about it. Null when there was nothing to tell. */
  alert: z
    .object({
      reason: z.enum(REASONS),
      startedAt: z.string(),
      announcedAt: z.string().nullable(),
      told: z.number().describe("how many channels it was sent to; 0 also when none asked for it"),
      waitsUntil: z.string().nullable().describe("it is not announced before the end of planned maintenance"),
      acknowledgedBy: z.string().nullable(),
      escalated: z.number().describe("how many further channels were told because nobody took it"),
    })
    .nullable(),
  /** The commit of the first and of the last one, and the deployment that brought it, where both are known. */
  first: deployment,
  last: deployment,
  days: z.array(z.object({ day: z.string(), count: z.number(), people: z.number() })),
  samples: z.array(sample),
});
export type ErrorGroupDetail = z.infer<typeof ErrorGroupDetailSchema>;
