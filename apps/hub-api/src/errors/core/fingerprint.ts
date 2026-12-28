import { createHash } from "node:crypto";
import { simplifyMessage } from "./message";
import type { Frame, Thrown } from "./stack";

/**
 * Which rule made a fingerprint. It is part of the fingerprint and stored with the group: a better rule gets a new number, so it opens new
 * groups instead of silently mixing with, or splitting, the ones that people already work on.
 */
export const RULE = 1;

/** This many of the app's own functions, from where the error was thrown outwards, say where it happened. */
const OWN_FRAMES = 3;
const CAUSES = 2;

/** `main.3f2a1b9c.js`, `index-DkFhTwQz.js`: letters with a digit among them, or with capitals inside. Eight characters may also hold a dash. */
const BUNDLE_HASH = /(?<=[.-])(?:(?=[A-Za-z_]*\d|[A-Z_]*[a-z]+[A-Z])\w{8,}(?=\.)|(?=[\w-]*[A-Z])(?=[\w-]*[a-z])[\w-]{8}(?=\.(?:m?js|css)$))/g;

/** The same file in every release: without the folder it was built in, the hash of a bundler and the query of a URL. */
export function stableFile(file: string): string {
  const path = file
    .replace(/[?#].*$/, "")
    .replace(/\\/g, "/")
    .replace(/^https?:\/\/[^/]*\//i, "")
    .replace(/^[a-z][a-z-]*:\/{0,3}/i, "")
    .replace(/^\.\//, "");
  return path
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .map((p) => p.replace(BUNDLE_HASH, "#").replace(/^(?=[a-f]*\d)[0-9a-f]{8,}$/i, "#").replace(/^\d+$/, "#"))
    .join("/");
}

/** The same function in every build: without the numbers a compiler gives to closures, and without addresses. */
export function stableFunction(fn: string): string {
  return fn
    .replace(/^(?:async |new |static |specialized |partial apply for |thunk for )+/, "")
    .replace(/ \[as [^\]]*\]/g, "")
    .replace(/\$\$Lambda\$?.*$/, "$$lambda")
    .replace(/\$\$ExternalSyntheticLambda\d+/g, "$$lambda")
    .replace(/\$\d+/g, "$")
    .replace(/closure #\d+/g, "closure")
    .replace(/0x[0-9a-f]+/gi, "")
    .replace(/<anonymous(?: closure)?>|<module>|<lambda>/g, "<>")
    .replace(/\s+/g, " ")
    .trim();
}

const JAVA_FILE = /^(?:SourceFile|Unknown Source|Native Method|Unknown|r8-map-id-.*|.*\.(?:java|kt|kts|scala|groovy|clj))$/;
/** A frame without its line: code that only moved is still the same code. In Java the class says more than the file, which a release may leave out. */
export const frameKey = (f: Frame): string => (JAVA_FILE.test(f.file) ? stableFunction(f.fn) : `${stableFile(f.file)} ${stableFunction(f.fn)}`);

/** The functions that tell this error from others: the app's own, or the innermost ones when none is. A recursion counts once. */
function telling(frames: readonly Frame[]): string[] {
  const own = frames.filter((f) => f.app);
  return [...new Set((own.length ? own : frames).filter(saysWhere).map(frameKey))].slice(0, OWN_FRAMES);
}
/** A binary without symbols gives only its own name, once or twice, and an address: the same for every error in it. */
const saysWhere = (f: Frame): boolean => f.line !== undefined || (stableFunction(f.fn) !== "" && f.fn !== f.file);

export interface Fingerprint {
  rule: number;
  /** `<rule>:<digest>` */
  id: string;
}

/**
 * What makes two errors the same: the type and the functions it went through, of the reported error and of its causes. The message counts
 * only where there are no functions, because it often holds a name or a number. `scope` keeps apart what must never meet, such as two services.
 */
export function fingerprint(thrown: readonly Thrown[], scope = ""): Fingerprint {
  const first = thrown[0] ?? { type: "", message: "", frames: [] };
  // the last cause says the most, and the errors in between the least
  const chain = [first, ...thrown.slice(1).slice(-CAUSES)];
  const parts = chain.map((t) => {
    const at = telling(t.frames);
    return [t.type, ...(at.length ? at : ["~", simplifyMessage(t.message)])];
  });
  const digest = createHash("sha256").update(JSON.stringify([RULE, scope, parts])).digest("hex").slice(0, 32);
  return { rule: RULE, id: `${RULE}:${digest}` };
}

/** Where to look first: the innermost function of the app, of the last cause that has one. */
export function culprit(thrown: readonly Thrown[]): string {
  const withFrames = thrown.filter((t) => t.frames.length);
  const f = [...withFrames].reverse().flatMap((t) => t.frames.filter((x) => x.app && saysWhere(x))).at(0) ?? withFrames.at(-1)?.frames[0];
  if (!f) return "";
  const file = stableFile(f.file);
  return (f.fn ? (file && !JAVA_FILE.test(f.file) ? `${f.fn} (${file})` : f.fn) : file).slice(0, 300);
}
