import { z } from "zod";
import { TimezoneSchema } from "../common/timezone-schema";
import { MAX_ONCE_MS, MAX_WEEKLY_MIN } from "./window";

const target = {
  teamId: z.string().min(1),
  title: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/),
  /** Every monitor and server of the team, also those added later. Otherwise the listed ones. */
  everything: z.boolean().default(false),
  monitorIds: z.array(z.string().min(1)).max(500).default([]),
  /** A server stands for its own offline alert, its metric monitors and the monitors of the apps on it. */
  serverIds: z.array(z.string().min(1)).max(500).default([]),
};
const named = (v: { everything: boolean; monitorIds: string[]; serverIds: string[] }) => v.everything || v.monitorIds.length + v.serverIds.length > 0;
const nothing = { message: "choose at least one monitor or server, or everything", path: ["monitorIds"] };

const Once = z.object({ repeat: z.literal("once"), ...target, startsAt: z.string().datetime(), endsAt: z.string().datetime() });
const Weekly = z.object({
  repeat: z.literal("weekly"),
  ...target,
  /** 1 = Monday ... 7 = Sunday. */
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM"),
  durationMin: z.number().int().min(1).max(MAX_WEEKLY_MIN),
  timezone: TimezoneSchema,
});

export const CreateWindowSchema = z.discriminatedUnion("repeat", [Once, Weekly]).superRefine((v, ctx) => {
  if (!named(v)) ctx.addIssue({ code: z.ZodIssueCode.custom, ...nothing });
  if (v.repeat !== "once") return;
  const length = new Date(v.endsAt).getTime() - new Date(v.startsAt).getTime();
  if (length <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "the maintenance must end after it starts", path: ["endsAt"] });
  if (length > MAX_ONCE_MS) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "maintenance can last 31 days at most: a longer one would hide a real outage", path: ["endsAt"] });
});
export type CreateWindowInput = z.infer<typeof CreateWindowSchema>;

export const WindowViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  everything: z.boolean(),
  monitorIds: z.array(z.string()),
  serverIds: z.array(z.string()),
  repeat: z.enum(["once", "weekly"]),
  weekdays: z.array(z.number()),
  startTime: z.string().nullable(),
  durationMin: z.number().nullable(),
  timezone: z.string().nullable(),
  state: z.enum(["scheduled", "active", "completed"]),
  /** The time it is on now, or else the next one; null when it is over. */
  startsAt: z.date().nullable(),
  endsAt: z.date().nullable(),
});
export type WindowView = z.infer<typeof WindowViewSchema>;
