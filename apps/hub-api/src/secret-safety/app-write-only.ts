import { ServiceUnavailableException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { readRunSecrets } from "../applications/run-secrets";
import { allVariableRows, loadVariableLayers } from "../shared-variables/variable-layers";
import { visibleEnv, writeOnlyMask, type Env } from "./write-only";

type Cipher = { encrypt(plain: string): string; decrypt(enc: string): string };
type Db = Pick<PrismaService, "application" | "sharedVariable" | "projectVariable" | "environmentVariable" | "appRunSecrets" | "deployment">;

/** The stored env of an app, or null when it cannot be read: a full write is how such an app is repaired, so it must not fail on the old value. */
export function readableEnv(crypto: Cipher, app: Application): Env | null {
  if (!app.envEnc) return (app.env as Env) ?? {};
  try {
    return JSON.parse(crypto.decrypt(app.envEnc)) as Env;
  } catch {
    return null;
  }
}

/** The names of an app's own variables whose value is never returned. A preview hides what its app hides now, whenever it was made. */
export async function writeOnlyNames(db: Pick<Db, "application">, app: Application): Promise<string[]> {
  const names = app.writeOnlyEnv ?? [];
  if (!app.isPreview || !app.parentAppId) return names;
  const parent = await db.application.findUnique({ where: { id: app.parentAppId }, select: { writeOnlyEnv: true } });
  return [...new Set([...names, ...(parent?.writeOnlyEnv ?? [])])];
}

/**
 * What logs hide even from a caller who may read secrets: the write-only values an app runs with (its own and those it inherits), and values
 * it was started with earlier that nobody can see any more (one of them may be a write-only value from before it was changed). Null, and the
 * log as it is, for an app without a write-only variable. Fails closed.
 */
export async function writeOnlyLogValues(db: Db, crypto: Cipher, app: Application): Promise<string[] | null> {
  try {
    const names = await writeOnlyNames(db, app);
    const env = readableEnv(crypto, app);
    if (!env && names.length) throw new Error("the stored variables are unreadable");
    const own = visibleEnv(env ?? {}, names);
    const shared = allVariableRows(await loadVariableLayers(db, app)).filter((v) => v.writeOnly);
    const values = [...own.writeOnly.map((k) => env![k]), ...shared.map((v) => crypto.decrypt(v.valueEnc))];
    if (!values.length) return null;
    const visible = new Set(Object.values(own.env));
    const earlier = (await readRunSecrets(db, crypto, app.id)).map((s) => s.value).filter((v) => !visible.has(v));
    return writeOnlyMask([...values, ...earlier]);
  } catch {
    throw new ServiceUnavailableException("could not load the write-only values to hide in this app's logs; try again");
  }
}
