import { z } from "zod";

/** Contabo signs in with four values (its control panel, Account, Security, API) instead of one token. */
const ContaboLoginSchema = z
  .object({
    clientId: z.string().trim().min(1).max(200),
    clientSecret: z.string().trim().min(1).max(500),
    apiUser: z.string().trim().min(1).max(200),
    apiPassword: z.string().min(1).max(500),
  })
  .strict();

export const CreateCloudCredentialSchema = z
  .object({
    teamId: z.string().min(1),
    name: z.string().min(1),
    provider: z.enum(["hetzner", "digitalocean", "vultr", "contabo"]),
    apiToken: z.string().min(1).optional(), // every provider but contabo
    contabo: ContaboLoginSchema.optional(), // contabo only
  })
  .superRefine((v, ctx) => {
    const [needed, other] = v.provider === "contabo" ? (["contabo", "apiToken"] as const) : (["apiToken", "contabo"] as const);
    if (v[needed] === undefined) ctx.addIssue({ code: "custom", path: [needed], message: `${needed} is required for ${v.provider}` });
    if (v[other] !== undefined) ctx.addIssue({ code: "custom", path: [other], message: `${other} is not used for ${v.provider}` });
  });
export type CreateCloudCredentialInput = z.infer<typeof CreateCloudCredentialSchema>;

export const UpdateCloudCredentialSchema = z.object({
  name: z.string().min(1).optional(),
  apiToken: z.string().min(1).optional(), // write-only; only re-encrypted (and re-verified) when supplied
  contabo: ContaboLoginSchema.optional(), // the same for a contabo credential
});
export type UpdateCloudCredentialInput = z.infer<typeof UpdateCloudCredentialSchema>;

export const ProvisionServerSchema = z.object({
  teamId: z.string().min(1),
  name: z.string().min(1).max(100),
  cloudCredentialId: z.string().min(1),
  provider: z.enum(["hetzner", "digitalocean", "vultr"]), // must match the credential's provider
  location: z.string().min(1),
  serverType: z.string().min(1),
  image: z.string().min(1).optional(),
});
export type ProvisionServerInput = z.infer<typeof ProvisionServerSchema>;
