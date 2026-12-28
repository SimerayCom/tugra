import { z } from "zod";
import { isSafeEnvValue } from "../common/env-key";

/** Where a variable applies: the whole team (neither id), one project, or one environment of a project. */
export const VariableScopeSchema = z
  .object({ projectId: z.string().min(1).optional(), environmentId: z.string().min(1).optional() })
  .refine((s) => !(s.projectId && s.environmentId), { message: "give a projectId or an environmentId, not both" });
export type VariableScope = z.infer<typeof VariableScopeSchema>;

export const SetSharedVarSchema = z.object({
  teamId: z.string().min(1),
  projectId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  key: z
    .string()
    .min(1)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "key must be a valid env var name"),
  // Shared variables stay single-line (and are not flaggable): a line break would define an extra variable in the env file.
  value: z.string().refine(isSafeEnvValue, { message: "environment value must not contain a newline" }),
  // true: deploys use the value and nobody gets it back. Omitted: as it was. false needs nothing more: the value sent here is the caller's own.
  writeOnly: z.boolean().optional(),
}).refine((v) => !(v.projectId && v.environmentId), { message: "give a projectId or an environmentId, not both" });
export type SetSharedVarInput = z.infer<typeof SetSharedVarSchema>;
