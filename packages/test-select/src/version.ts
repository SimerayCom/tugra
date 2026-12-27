import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { sha } from "./util";

/** A name for the code in a folder: the same for the same files, another one as soon as any of them differs. */
export function versionOf(dir: string): string {
  const files = readdirSync(dir).filter((f) => /\.[jt]s$/.test(f) && !/\.d\.ts$|\.spec\.[jt]s$/.test(f)).sort();
  return sha(files.map((f) => `${f} ${sha(readFileSync(join(dir, f)))}`).join("\n"));
}

let own: string | undefined;
/** The version of this tool and of the compiler it takes sources apart with. A record made by another one says nothing: what is noted, and how it is compared, may have changed. */
export const toolVersion = (): string => (own ??= `${versionOf(__dirname)} ${ts.version}`);
