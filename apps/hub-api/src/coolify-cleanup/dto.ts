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

/** A check may leave out, on purpose, checklist items that carry no data: a notification channel kind (`notification:email`). */
export const CheckSchema = z
  .object({
    waive: z
      .array(z.string().regex(/^notification:[a-z0-9_-]{1,40}$/))
      .max(20)
      .optional(),
  })
  .strict()
  .default({}); // a check with no body (every caller before this) leaves nothing out
export type CheckInput = z.infer<typeof CheckSchema>;

/** Remove the last Coolify folders: the server's exact name, and the S3 destination (of the server's team, encrypted) the archive goes to. */
export const LeftoversSchema = z
  .object({
    confirm: z.string().min(1).max(200),
    destinationId: z.string().min(1).max(64),
  })
  .strict();
export type LeftoversInput = z.infer<typeof LeftoversSchema>;
