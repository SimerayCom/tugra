import { z } from "zod";

export const StatusQuerySchema = z.object({ teamId: z.string().min(1).max(64) }).strict();
export type StatusQuery = z.infer<typeof StatusQuerySchema>;

/** `GET /coolify-move/env-integrity`: the environment integrity of one server, or of every in-place server of one campaign. */
export const IntegrityQuerySchema = z
  .object({ serverId: z.string().min(1).max(64).optional(), campaignId: z.string().min(1).max(64).optional() })
  .strict()
  .refine((q) => (q.serverId === undefined) !== (q.campaignId === undefined), { message: "give serverId or campaignId" });
export type IntegrityQuery = z.infer<typeof IntegrityQuerySchema>;
