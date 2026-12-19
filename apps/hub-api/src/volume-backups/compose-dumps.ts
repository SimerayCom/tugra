import { z } from "zod";
import { composeServiceNames } from "../deploy/compose-script";

/**
 * A compose service's database dump, taken with the app's volume backups: `dump` runs in the service's running container and its
 * output is the backup (e.g. `pg_dumpall -U postgres`); `restore` runs there with the backup on its standard input (e.g.
 * `psql -U postgres`). The copy of a running database's files can be torn; a dump made by the database itself is not.
 * Stored on the app (Application.composeDumps); each dump is a backup item named `dump-<service>` next to the volumes.
 */
const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,58}$/; // `dump-` + this stays a valid backup item name (64 characters)
/** One line, printable: the command is run as `sh -c '<command>'` inside the container, never by the agent's own shell. */
const command = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((c) => !/[\u0000-\u001f\u007f]/.test(c), "one line of printable text");

export const ComposeDumpSchema = z.object({ service: z.string().regex(SERVICE_RE), dump: command, restore: command }).strict();
export const ComposeDumpsSchema = z
  .array(ComposeDumpSchema)
  .max(10)
  .refine((list) => new Set(list.map((d) => d.service)).size === list.length, "one dump per service");
export type ComposeDump = z.infer<typeof ComposeDumpSchema>;
/** PUT /apps/:id/volume-backups/compose-dumps: the whole list (an empty list turns the dumps off). */
export const ComposeDumpsBodySchema = z.object({ dumps: ComposeDumpsSchema }).strict();

export const DUMP_PREFIX = "dump-";
export const dumpItemName = (service: string): string => `${DUMP_PREFIX}${service}`;

/** The stored dumps of an app (a malformed value reads as none: a backup never runs a command it cannot vouch for). */
export function parseComposeDumps(raw: unknown): ComposeDump[] {
  const r = ComposeDumpsSchema.safeParse(raw ?? []);
  return r.success ? r.data : [];
}

/** Why these dumps cannot be stored for this compose file (a service it does not have), or null. */
export function composeDumpsProblem(dumps: ComposeDump[], composeFile: string | null | undefined): string | null {
  const services = new Set(composeServiceNames(composeFile));
  const missing = dumps.filter((d) => !services.has(d.service)).map((d) => d.service);
  return missing.length ? `the compose file has no service named ${missing.join(", ")}` : null;
}
