import { z } from "zod";
import { ContaboLoginSchema } from "../cloud/dto";
import { DNS_PROVIDERS } from "./dns-provider";

/** Create a team-scoped DNS-provider credential (one-click custom-domain auto-setup, cutover, DNS-01).
 *  `apiToken` is write-only — verified against the provider then encrypted; never returned. */
export const CreateDnsCredentialSchema = z.object({
  teamId: z.string().min(1),
  name: z.string().min(1),
  provider: z.enum(DNS_PROVIDERS),
  apiToken: z.string().min(1).optional(), // every provider but contabo
  contabo: ContaboLoginSchema.optional(), // contabo only
  cfAccountId: z.string().min(1).optional(),
}).superRefine((v, ctx) => {
  const [needed, other] = v.provider === "contabo" ? (["contabo", "apiToken"] as const) : (["apiToken", "contabo"] as const);
  if (v[needed] === undefined) ctx.addIssue({ code: "custom", path: [needed], message: `${needed} is required for ${v.provider}` });
  if (v[other] !== undefined) ctx.addIssue({ code: "custom", path: [other], message: `${other} is not used for ${v.provider}` });
});
export type CreateDnsCredentialInput = z.infer<typeof CreateDnsCredentialSchema>;

/** Update a DNS credential. `apiToken` is write-only: only re-verified + re-encrypted when supplied. */
export const UpdateDnsCredentialSchema = z.object({
  name: z.string().min(1).optional(),
  apiToken: z.string().min(1).optional(),
  contabo: ContaboLoginSchema.optional(), // the same for a contabo credential
  cfAccountId: z.string().min(1).nullable().optional(),
});
export type UpdateDnsCredentialInput = z.infer<typeof UpdateDnsCredentialSchema>;

/** Preview or apply the mail-deliverability DNS records (MX/SPF/DMARC/DKIM) for a domain, via a team DNS
 *  credential. The record values themselves are derived server-side (buildMailDnsRecords); the body only supplies
 *  the domain, the mail host, an optional DKIM key the mail server generated, and the DMARC knobs. `overwrite`
 *  opts into replacing an existing (foreign) mail record instead of surfacing it as a conflict. */
export const MailDnsRequestSchema = z.object({
  credentialId: z.string().min(1),
  domain: z.string().min(1),
  mailHost: z.string().min(1),
  dkim: z.object({ selector: z.string().min(1), publicKey: z.string().min(1) }).optional(),
  dmarcPolicy: z.enum(["none", "quarantine", "reject"]).optional(),
  dmarcReportTo: z.string().min(1).optional(),
  overwrite: z.boolean().optional(),
});
export type MailDnsRequestInput = z.infer<typeof MailDnsRequestSchema>;
