import { z } from "zod";
import { CRITICAL_RULES } from "../deploy/compose-policy-rules";

export const MAX_EXCEPTION_DAYS = 30;

/** A time-boxed exception for an EXISTING app: named critical rules, a reason, at most 30 days. No wildcard, no open end. */
export const GrantPolicyExceptionSchema = z
  .object({
    appId: z.string().trim().min(1).max(64),
    rules: z.array(z.enum(CRITICAL_RULES as [string, ...string[]])).min(1).max(12),
    reason: z.string().trim().min(10, "give a reason of at least 10 characters").max(500),
    days: z.number().int().min(1).max(MAX_EXCEPTION_DAYS),
  })
  .strict();
export type GrantPolicyExceptionInput = z.infer<typeof GrantPolicyExceptionSchema>;
