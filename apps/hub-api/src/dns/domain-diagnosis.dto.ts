import { z } from "zod";
import { DIAGNOSIS_CODES, DIAGNOSIS_SPECIALS, DIAGNOSIS_STATUSES, DIAGNOSIS_STEPS } from "./domain-diagnosis";

/** Without a name: the app's primary domain. */
export const DomainNameSchema = z.object({ hostname: z.string().trim().toLowerCase().min(1).max(253).optional() });
export type DomainNameInput = z.infer<typeof DomainNameSchema>;

export const DomainDiagnosisSchema = z.object({
  hostname: z.string(),
  /** Every name this app answers for. */
  hostnames: z.array(z.string()),
  checkedAt: z.string(),
  result: z.enum(["ok", "partial", "failed"]),
  failedStep: z.enum(DIAGNOSIS_STEPS).nullable(),
  steps: z.array(z.object({ key: z.enum(DIAGNOSIS_STEPS), status: z.enum(DIAGNOSIS_STATUSES), code: z.enum(DIAGNOSIS_CODES), expected: z.array(z.string()), found: z.array(z.string()) })),
  special: z.enum(DIAGNOSIS_SPECIALS).nullable(),
  sslMode: z.string().nullable(),
  certificate: z.object({ issuer: z.string().nullable(), validTo: z.string().nullable(), daysRemaining: z.number().nullable(), names: z.array(z.string()) }).nullable(),
  records: z.array(z.object({ type: z.enum(["A", "AAAA"]), name: z.string(), content: z.string() })),
  canRetryCertificate: z.boolean(),
  nextAttemptAt: z.string().nullable(),
  pq: z.object({ answer: z.enum(["yes", "no", "unknown"]), edge: z.boolean() }).nullable(),
});

export type DomainDiagnosisView = z.infer<typeof DomainDiagnosisSchema>;

export const RETRY_REASONS = ["dns", "proxy", "limit", "server_offline"] as const;
export const RetryCertificateSchema = z.object({
  /** `issued`: a valid certificate is already served. `asked`: the proxy was asked to order one. `waiting`: not asked, see `reason`. */
  state: z.enum(["issued", "asked", "waiting"]),
  reason: z.enum(RETRY_REASONS).nullable(),
  /** When it can be asked for again. */
  nextAttemptAt: z.string().nullable(),
});
export type RetryCertificateResult = z.infer<typeof RetryCertificateSchema>;
