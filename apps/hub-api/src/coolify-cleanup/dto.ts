import { z } from "zod";

/** The owner's confirmation: the server's exact name and the fingerprint of the list they saw. */
export const ConfirmSchema = z
  .object({
    confirm: z.string().min(1).max(200),
    listHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type ConfirmInput = z.infer<typeof ConfirmSchema>;

/** Start a retire: the server's exact name, and the S3 destination (of the Coolify host's team, encrypted) the backup goes to. */
export const RetireStartSchema = z
  .object({
    confirm: z.string().min(1).max(200),
    destinationId: z.string().min(1).max(64),
  })
  .strict();
export type RetireStartBody = z.infer<typeof RetireStartSchema>;

/** Take Coolify's SSH key off the retired server: the server's exact name, the owner's own public key (optional) and whether to turn passwords off. */
export const RetireKeySchema = z
  .object({
    confirm: z.string().min(1).max(200),
    addPublicKey: z.string().max(2000).nullable().optional(),
    harden: z.boolean().default(true),
  })
  .strict();
export type RetireKeyBody = z.infer<typeof RetireKeySchema>;
