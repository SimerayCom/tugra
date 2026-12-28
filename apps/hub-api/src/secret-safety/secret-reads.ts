import { noteCounted } from "../audit/counted-entries";

/** What kind of secret value was returned to somebody. */
export type SecretKind = "app.env" | "app.build_args" | "app.build_secrets" | "database.env" | "database.config_file" | "database.credentials" | "variables";

/** Secret values left the hub: who got them and of what, never the values. Counted per hour (audit/counted-entries.ts). */
export function noteSecretRead(r: { userId: string; kind: SecretKind; target: string; teamId?: string | null; names?: number; scope?: Record<string, string> }): void {
  noteCounted({
    actor: r.userId,
    action: `secret.read.${r.kind}`,
    target: r.target,
    teamId: r.teamId ?? null,
    meta: { ...(r.scope ?? {}), ...(r.names === undefined ? {} : { names: r.names }) }, // how many, not which
  });
}
