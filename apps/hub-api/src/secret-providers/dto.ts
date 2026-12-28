import { z } from "zod";
import { SECRET_STORE_KINDS } from "./secret-stores.service";

/** An http(s) URL for an operator-supplied external store address (mirrors the importer's baseUrl). Capped
 *  so a huge value can't bloat the row / URL; an SSRF guard (loopback/metadata) is applied at use time. */
const HttpUrl = z
  .string()
  .min(1)
  .max(2048)
  .url()
  .refine((u) => /^https?:\/\//i.test(u), { message: "address must be an http(s) URL" });

const ClientId = z.string().trim().min(1).max(256);

/** Create a team-scoped external secret-store provider: HashiCorp Vault (`token`) or Infisical (`clientId` and, as
 *  `token`, the client secret of a machine identity). `token` is write-only: verified against the store then
 *  encrypted; never returned. (Lengths capped to bound row/URL/log size.) */
export const CreateSecretProviderSchema = z.object({
  teamId: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  kind: z.enum(SECRET_STORE_KINDS),
  address: HttpUrl,
  token: z.string().min(1).max(8192), // Vault tokens / JWTs can be long
  clientId: ClientId.optional(), // Infisical only
});
export type CreateSecretProviderInput = z.infer<typeof CreateSecretProviderSchema>;

/** Update a secret provider. `token` is write-only: only re-verified + re-encrypted when supplied. `kind`
 *  is immutable (a different store is a different provider). A new Infisical secret keeps the stored client ID unless
 *  `clientId` comes with it. */
export const UpdateSecretProviderSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  address: HttpUrl.optional(),
  token: z.string().min(1).max(8192).optional(),
  clientId: ClientId.optional(),
});
export type UpdateSecretProviderInput = z.infer<typeof UpdateSecretProviderSchema>;

/** Bind an external secret to an app's runtime env: fetch `remoteKey` from `providerId` at deploy time and
 *  inject it under `envVar`. The value is never stored. `remoteKey` is a provider-specific locator (Vault:
 *  "<mount>/<path>#<field>", Infisical: "<project id>/<environment>/<folder>#<secret name>"), validated against the provider's kind when the ref is created. */
export const CreateSecretRefSchema = z.object({
  providerId: z.string().min(1).max(64),
  envVar: z.string().min(1).max(128).optional(), // required for one variable; the service enforces the strict env-key policy
  remoteKey: z.string().min(1).max(512),
  wholePath: z.boolean().optional(), // remoteKey names a whole secret (Vault) or folder (Infisical) and every field of it is injected
  prefix: z.string().max(64).optional(), // whole path only: put in front of each field name
  onlyIfSame: z.boolean().optional(), // one variable only: read the store now and bind only when it holds the value the app uses today
});
export type CreateSecretRefInput = z.infer<typeof CreateSecretRefSchema>;

/** Ask which fields a whole-path binding would inject (names only). */
export const SecretPathFieldsSchema = z.object({
  providerId: z.string().min(1).max(64),
  remoteKey: z.string().min(1).max(512),
  prefix: z.string().max(64).optional(),
});
export type SecretPathFieldsInput = z.infer<typeof SecretPathFieldsSchema>;
