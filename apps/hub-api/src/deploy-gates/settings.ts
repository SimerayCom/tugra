import { createHash } from "node:crypto";
import { z } from "zod";
import { TimezoneSchema } from "../common/timezone-schema";
import { MAX_ONCE_MS, MAX_WEEKLY_MIN, spanAt, type WindowTimes } from "../maintenance/window";
import { ScanRuleSchema } from "./scan/rule";

const Once = z.object({ repeat: z.literal("once"), startsAt: z.string().datetime(), endsAt: z.string().datetime() });
const Weekly = z.object({
  repeat: z.literal("weekly"),
  /** 1 = Monday ... 7 = Sunday. */
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM"),
  durationMin: z.number().int().min(1).max(MAX_WEEKLY_MIN),
  timezone: TimezoneSchema,
});

/** Hours in which nothing new is released. */
export const FreezeSchema = z.discriminatedUnion("repeat", [Once, Weekly]).superRefine((v, ctx) => {
  if (v.repeat !== "once") return;
  const length = Date.parse(v.endsAt) - Date.parse(v.startsAt);
  if (length <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "it must end after it starts", path: ["endsAt"] });
  if (length > MAX_ONCE_MS) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "it can last 31 days at most", path: ["endsAt"] });
});
export type Freeze = z.infer<typeof FreezeSchema>;

export const MAX_FREEZES = 10;
export const TEST_WAIT_MIN = { min: 5, max: 24 * 60, default: 60 } as const;

/** What a deployment of the app has to pass (Application.deployGate; null = nothing). */
export const GateSettingsSchema = z.object({
  /** Somebody has to approve it. */
  approval: z.boolean().default(false),
  /** Its commit needs a passed run of this test profile. */
  testProfileId: z.string().min(1).max(64).nullable().default(null),
  /** How long a result is waited for. */
  testWaitMin: z.number().int().min(TEST_WAIT_MIN.min).max(TEST_WAIT_MIN.max).default(TEST_WAIT_MIN.default),
  /** What happens when the test result cannot be learned: no run in time, a run that broke, a commit that could not be read. */
  whenUnknown: z.enum(["stop", "pass"]).default("stop"),
  freezes: z.array(FreezeSchema).max(MAX_FREEZES).default([]),
  /** Its image must have no known vulnerability of some level. Judged when the image is there: after the build, before anything starts. */
  scan: ScanRuleSchema.nullable().default(null),
});
export type GateSettings = z.infer<typeof GateSettingsSchema>;

export const NO_GATE: GateSettings = { approval: false, testProfileId: null, testWaitMin: TEST_WAIT_MIN.default, whenUnknown: "stop", freezes: [], scan: null };

export const isOpenGate = (s: GateSettings): boolean => !s.approval && !s.testProfileId && !s.freezes.length && !s.scan;

/** The stored settings. Null = the app has no gate. What cannot be read must not let everything through: then a person decides. */
export function readSettings(stored: unknown): GateSettings | null {
  if (stored === null || stored === undefined) return null;
  const read = GateSettingsSchema.safeParse(stored);
  if (!read.success) return { ...NO_GATE, approval: true };
  return isOpenGate(read.data) ? null : read.data;
}

/** Would a deployment that comes now have to wait? A look into its image is no wait: it is part of the deployment. */
export function holdsNow(stored: unknown, now = new Date()): boolean {
  const s = readSettings(stored);
  return !!s && (s.approval || !!s.testProfileId || !!frozenUntil(s.freezes, now));
}

const timesOf = (f: Freeze): WindowTimes =>
  f.repeat === "once"
    ? { startsAt: new Date(f.startsAt), endsAt: new Date(f.endsAt), weekdays: [], startTime: null, durationMin: null, timezone: null }
    : { startsAt: new Date(0), endsAt: null, weekdays: f.weekdays, startTime: f.startTime, durationMin: f.durationMin, timezone: f.timezone };

/** When the freeze that is on now ends; null = none is on. One that begins before another has ended prolongs it. */
export function frozenUntil(freezes: readonly Freeze[], now: Date): Date | null {
  let until: Date | null = null;
  for (let i = 0; i <= freezes.length; i++) {
    const at = until ?? now;
    const ends = freezes.map((f) => spanAt(timesOf(f), at)?.end.getTime() ?? 0);
    const last = Math.max(0, ...ends);
    if (last <= at.getTime()) break;
    until = new Date(last);
  }
  return until;
}

export interface WhatIsDeployed {
  source: string;
  image?: string | null;
  gitUrl?: string | null;
  gitBranch?: string | null;
  gitCommit?: string | null;
  composePath?: string | null;
  composeFile?: string | null;
  inlineDockerfile?: string | null;
}

/** A fingerprint of what the app deploys. An approval counts only for what it was given for. */
export function targetOf(a: WhatIsDeployed): string {
  return createHash("sha256")
    .update(JSON.stringify([a.source, a.image ?? null, a.gitUrl ?? null, a.gitBranch ?? null, a.gitCommit ?? null, a.composePath ?? null, a.composeFile ?? null, a.inlineDockerfile ?? null]))
    .digest("hex");
}
