import { LOG_STORE_RETAIN_DAYS } from "@tugra/shared";
import type { PrismaService } from "../prisma/prisma.service";
import { maskableValues, urlPasswords } from "./log-mask";

/**
 * The secret values an app was started with, remembered (encrypted, one row per app) so masked logs keep hiding a value after it was
 * changed or deleted: until the next deploy the container still runs with it, and the server keeps the lines it printed.
 */
export interface RunSecret {
  value: string;
  /** When a run with this value was last dispatched (ISO). */
  at: string;
}

type Cipher = { encrypt(plain: string): string; decrypt(enc: string): string };
type Db = Pick<PrismaService, "appRunSecrets" | "deployment">;

const DAY_MS = 86_400_000;
/** The servers keep an app's log lines this long; a value is forgotten a day after the last line that can hold it. */
export const RUN_SECRET_KEEP_MS = (LOG_STORE_RETAIN_DAYS + 1) * DAY_MS;
/** A run is recorded just after its deployment row starts; the margin only keeps a value longer. */
const START_MARGIN_MS = 3_600_000;
/** An app whose values change on every deploy (dynamic credentials): the newest ones are kept. */
export const RUN_SECRETS_MAX = 5000;

/**
 * Pure: the values to remember once a run with `current` is dispatched. An older value stays while the serving container may hold it, and
 * for RUN_SECRET_KEEP_MS after the run that replaced it went live. `serving` null (not known): nothing is forgotten.
 */
export function mergeRunSecrets(known: RunSecret[], current: string[], serving: { startedAt: Date; liveAt: Date } | null, now: Date): RunSecret[] {
  const run = new Set(current);
  const gone = serving !== null && now.getTime() - serving.liveAt.getTime() > RUN_SECRET_KEEP_MS;
  const older = known.filter((s) => !run.has(s.value) && !(gone && Date.parse(s.at) < serving.startedAt.getTime() - START_MARGIN_MS));
  older.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return [...current.map((value) => ({ value, at: now.toISOString() })), ...older].slice(0, RUN_SECRETS_MAX);
}

/** Every value the app was started with that is still remembered. Throws when the row cannot be read (the caller must not show unmasked text). */
export async function readRunSecrets(db: Db, crypto: Cipher, appId: string): Promise<RunSecret[]> {
  const row = await db.appRunSecrets.findUnique({ where: { appId }, select: { valuesEnc: true } });
  return row ? (JSON.parse(crypto.decrypt(row.valuesEnc)) as RunSecret[]) : [];
}

/** The remembered values as a mask takes them. Only what was worth hiding is kept there, so a short or all-digit one is a secret for certain. */
export function rememberedValues(secrets: readonly RunSecret[]): string[] {
  const values = secrets.map((s) => s.value);
  return maskableValues([], [...values, ...urlPasswords(values)]);
}

/** Remember the values of a run that is about to be dispatched; `certain` are secrets whatever they look like (knownSecrets in log-mask.ts). */
export async function recordRunSecrets(db: Db, crypto: Cipher, app: { id: string; servingDeploymentId: string | null }, values: Iterable<string | null | undefined>, certain: Iterable<string | null | undefined> = [], now: Date = new Date()): Promise<void> {
  const current = maskableValues(values, certain);
  const known = await readRunSecrets(db, crypto, app.id);
  if (!current.length && !known.length) return;
  const dep = app.servingDeploymentId
    ? await db.deployment.findUnique({ where: { id: app.servingDeploymentId }, select: { createdAt: true, startedAt: true, liveAt: true } })
    : null;
  const serving = dep ? { startedAt: dep.startedAt ?? dep.createdAt, liveAt: dep.liveAt ?? dep.createdAt } : null;
  const valuesEnc = crypto.encrypt(JSON.stringify(mergeRunSecrets(known, current, serving, now)));
  await db.appRunSecrets.upsert({ where: { appId: app.id }, create: { appId: app.id, valuesEnc }, update: { valuesEnc } });
}
