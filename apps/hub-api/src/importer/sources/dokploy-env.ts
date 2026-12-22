import { isValidUserEnvKey } from "../../common/env-key";
import { ENV_REPORT_KEY_MAX, ENV_REPORT_MAX_ENTRIES, type EnvReport } from "../env-report";

/**
 * Pure reading of Dokploy env blobs. Dokploy keeps ONE dotenv text per scope (project, environment, resource) and expands
 * `${{project.K}}`, `${{environment.K}}` and `${{K}}` (the resource's own variable) only when it deploys, so the API returns the
 * unexpanded text. This file gives the value the source container really got, or says why there is none.
 *
 * One classifier feeds the plan's report (names and reason codes) and the apply-time values, so the two can never disagree.
 */

export interface DokployEnvEntry {
  key: string;
  value: string;
  /** Read after a quote that is never closed: the "name" may be a piece of a broken multi-line secret, so it is never reported. */
  fragment?: true;
}

/** The dotenv texts a resource's references read from. Absent = the source did not return that scope. */
export interface DokployEnvScopes {
  project?: string | null;
  environment?: string | null;
}

export type DokployUnresolvedWhy = "reference" | "vault" | "encrypted";

export interface DokployEnvResult {
  values: Record<string, string>;
  unresolved: Array<{ key: string; why: DokployUnresolvedWhy }>;
  invalidKeys: string[];
}

const HEAD_RE = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:\s)/;
const QUOTES = new Set(["'", '"', "`"]);

/** Where the quoted value that opens at `open` ends: the first quote not preceded by a backslash or, failing that, an escaped one.
 *  Only blanks or a comment may follow it on its line. -1 = the text there is not a quoted value. */
function closingQuote(text: string, open: number): number {
  const q = text[open];
  const candidates: number[] = [];
  for (let i = text.indexOf(q, open + 1); i >= 0; i = text.indexOf(q, i + 1)) {
    candidates.push(i);
    if (text[i - 1] !== "\\" || i - 1 === open) break;
  }
  for (const at of candidates.reverse()) {
    const eol = text.indexOf("\n", at);
    const tail = text.slice(at + 1, eol < 0 ? undefined : eol).trim();
    if (!tail || tail.startsWith("#")) return at;
  }
  return -1;
}

/**
 * Parse one Dokploy env text with the rules of the dotenv format Dokploy uses: an unquoted value ends at the first `#`, a quoted one may
 * span lines, `\n` and `\r` are expanded in double quotes only, and other escapes stay as written.
 */
export function parseDokployEnv(blob?: string | null): DokployEnvEntry[] {
  if (!blob) return [];
  const text = blob.replace(/\r\n?/g, "\n");
  const out: DokployEnvEntry[] = [];
  let broken = false;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const eol = nl < 0 ? text.length : nl;
    const line = text.slice(pos, eol);
    const head = HEAD_RE.exec(line);
    let next = eol + 1;
    if (head) {
      const rhs = line.slice(head[0].length);
      let start = pos + head[0].length + (rhs.length - rhs.trimStart().length);
      // An empty right-hand side followed by a quote on a later line: dotenv reads that quoted text as the value.
      if (start >= eol) start += text.slice(start).length - text.slice(start).trimStart().length;
      const quote = start < text.length && QUOTES.has(text[start]) ? text[start] : undefined;
      const close = quote ? closingQuote(text, start) : -1;
      let value: string;
      let inner = quote;
      if (close >= 0) {
        value = text.slice(start + 1, close);
        const after = text.indexOf("\n", close);
        next = after < 0 ? text.length : after + 1;
      } else {
        value = rhs.split("#", 1)[0].trim();
        if (quote && value.length > 1 && value.endsWith(quote)) value = value.slice(1, -1);
        else inner = undefined;
      }
      if (inner === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
      out.push({ key: head[1], value, ...(broken ? { fragment: true as const } : {}) });
      if (quote && close < 0 && inner === undefined) broken = true;
    }
    pos = next;
  }
  return out;
}

const lookup = (blob?: string | null): Map<string, string> => new Map(parseDokployEnv(blob).map((e) => [e.key, e.value]));

const isCiphertext = (v: string): boolean => v.trimStart().startsWith("enc:v1:");
const VAULT_RE = /\$\{\{\s*vault\./i;

/**
 * Expand one resource's env text. The passes run in Dokploy's order (project, then environment, then the resource's own RAW values) and
 * each runs once. Dokploy refuses to deploy a missing name; here the variable is reported instead, never carried as literal text.
 */
export function resolveDokployEnv(blob: string | null | undefined, scopes: DokployEnvScopes): DokployEnvResult {
  const project = lookup(scopes.project);
  const environment = lookup(scopes.environment);
  const entries = parseDokployEnv(blob);
  const self = new Map(entries.map((e) => [e.key, e.value]));
  const fragments = new Set(entries.filter((e) => e.fragment).map((e) => e.key));

  const values: Record<string, string> = Object.create(null); // null-proto: a key like "__proto__" is a real entry, not the setter
  const unresolved: DokployEnvResult["unresolved"] = [];
  const invalidKeys: string[] = [];
  for (const [key, raw] of self) {
    if (!isValidUserEnvKey(key)) {
      if (!fragments.has(key)) invalidKeys.push(key);
      continue;
    }
    let missing = false;
    const from = (vars: Map<string, string>) => (whole: string, name: string): string => {
      const v = vars.get(name);
      if (v !== undefined) return v;
      missing = true;
      return whole;
    };
    const value = VAULT_RE.test(raw)
      ? raw
      : raw
          .replace(/\$\{\{project\.(.*?)\}\}/g, from(project))
          .replace(/\$\{\{environment\.(.*?)\}\}/g, from(environment))
          .replace(/\$\{\{(?!\s*vault\.)(.*?)\}\}/gi, from(self));
    if (VAULT_RE.test(value)) unresolved.push({ key, why: "vault" });
    else if (isCiphertext(raw) || value.includes("enc:v1:")) unresolved.push({ key, why: "encrypted" });
    else if (missing || value.includes("${{")) unresolved.push({ key, why: "reference" });
    else values[key] = value;
  }
  return { values, unresolved, invalidKeys };
}

export interface DokployEnvClassified extends DokployEnvResult {
  /** Names that come from the build-arguments text. */
  buildKeys: Set<string>;
}

/**
 * An app's variables: the runtime text and, for an application, its build arguments. Tugra keeps one value per name, so the value the
 * running container has wins over a build argument of the same name.
 */
export function classifyDokployEnv([env, buildArgs]: readonly [string | null | undefined, (string | null | undefined)?], scopes: DokployEnvScopes): DokployEnvClassified {
  const run = resolveDokployEnv(env, scopes);
  const build = resolveDokployEnv(buildArgs, scopes);
  const taken = new Set([...Object.keys(run.values), ...run.unresolved.map((u) => u.key)]);
  const values: Record<string, string> = Object.assign(Object.create(null), run.values);
  for (const [k, v] of Object.entries(build.values)) if (!taken.has(k)) values[k] = v;
  return {
    values,
    unresolved: [...run.unresolved, ...build.unresolved.filter((u) => !taken.has(u.key))],
    invalidKeys: [...new Set([...run.invalidKeys, ...build.invalidKeys])],
    buildKeys: new Set([...Object.keys(build.values), ...build.unresolved.map((u) => u.key)]),
  };
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const clip = (k: string): string => k.slice(0, ENV_REPORT_KEY_MAX);

/** The plan's view of {@link classifyDokployEnv}: names and reason codes, never a value. */
export function dokployEnvReport(blobs: readonly [string | null | undefined, (string | null | undefined)?], scopes: DokployEnvScopes): EnvReport {
  const c = classifyDokployEnv(blobs, scopes);
  return {
    total: Object.keys(c.values).length + c.unresolved.length + c.invalidKeys.length,
    previewSkipped: 0,
    unresolved: c.unresolved
      .map((u) => ({ key: clip(u.key), reason: u.why === "reference" ? ("SHARED_UNEXPANDED" as const) : ("NO_VALUE" as const) }))
      .sort((a, b) => byName(a.key, b.key))
      .slice(0, ENV_REPORT_MAX_ENTRIES),
    invalidKeys: c.invalidKeys.map(clip).sort(byName).slice(0, ENV_REPORT_MAX_ENTRIES),
    tokenReadOnly: false,
  };
}
