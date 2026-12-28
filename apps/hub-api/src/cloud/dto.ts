import { z } from "zod";

/** Contabo signs in with four values (its control panel, Account, Security, API) instead of one token. */
export const ContaboLoginSchema = z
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
  name: z.string().trim().min(1).max(100), // trimmed like the server row: a repeated order is recognised by it
  cloudCredentialId: z.string().min(1),
  provider: z.enum(["hetzner", "digitalocean", "vultr", "contabo"]), // must match the credential's provider
  location: z.string().min(1),
  serverType: z.string().min(1),
  image: z.string().min(1).optional(),
  // Contabo only, and required there: the order starts a paid contract, so it repeats the price the person was shown (GET /servers/provision/offer)
  order: z.object({ monthlyCents: z.number().int().positive(), currency: z.string().length(3), periodMonths: z.number().int().positive() }).strict().optional(),
});
export type ProvisionServerInput = z.infer<typeof ProvisionServerSchema>;

export const OrderOfferQuerySchema = z.object({ provider: z.enum(["contabo"]) });
export type OrderOfferQuery = z.infer<typeof OrderOfferQuerySchema>;

const OptionSchema = z.object({ value: z.string(), label: z.string() });
/** What a paid order can choose from, with the price of each plan. */
export const OrderOfferSchema = z.object({
  provider: z.enum(["contabo"]),
  periodMonths: z.number().int(),
  currency: z.string(),
  vatIncluded: z.boolean(),
  priceDate: z.string(),
  priceSource: z.string(),
  locations: z.array(OptionSchema),
  images: z.array(OptionSchema),
  defaultImage: z.string(),
  plans: z.array(OptionSchema.extend({ cores: z.number(), memoryGb: z.number(), diskGb: z.number().nullable(), monthlyCents: z.number().int() })),
});
