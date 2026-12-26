import { z } from "zod";
import { PROJECT_TOKEN_SCOPES } from "./project-token";
import { SCOPES } from "./scopes";

export const CreateApiTokenSchema = z.object({
  name: z.string().min(1).max(100),
  // Least-privilege by default: an unspecified token is read-only (so existing/CLI callers that omit
  // scopes keep working, just read-only). The UI presents the full picker.
  scopes: z.array(z.enum(SCOPES)).nonempty().default(["read"]),
  expiresInDays: z.number().int().min(1).max(3650).optional(),
  // Limit the token to one project: it can then only read that project, and its logs with read:logs.
  projectId: z.string().min(1).max(64).optional(),
}).superRefine((d, ctx) => {
  if (!d.projectId) return;
  const extra = d.scopes.filter((s) => !(PROJECT_TOKEN_SCOPES as readonly string[]).includes(s));
  if (extra.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scopes"], message: `not available for a token limited to one project: ${extra.join(", ")}` });
});
export type CreateApiTokenInput = z.infer<typeof CreateApiTokenSchema>;

// Rename and/or re-scope an existing token. Re-scoping may only NARROW (service-enforced) — a token never
// gains capability after it is minted; widening means creating a new token.
export const UpdateApiTokenSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    scopes: z.array(z.enum(SCOPES)).nonempty().optional(),
  })
  .refine((d) => d.name !== undefined || d.scopes !== undefined, { message: "provide name and/or scopes" });
export type UpdateApiTokenInput = z.infer<typeof UpdateApiTokenSchema>;

// With the new secret, optionally a new life: this many days from now, or null for no expiry. Left out, the expiry stays as it is.
export const RotateApiTokenSchema = z.object({ expiresInDays: z.number().int().min(1).max(3650).nullable().optional() });
export type RotateApiTokenInput = z.infer<typeof RotateApiTokenSchema>;
