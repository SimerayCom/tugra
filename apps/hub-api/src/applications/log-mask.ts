/**
 * Masked logs: what a token with `read:logs` but not `read:secrets` sees of an app's container logs. Every value the hub knows the
 * app holds as a secret (its own env, the team's shared variables, linked database URLs, build args and secrets, git and registry
 * credentials, external secret-store values) is replaced wherever it appears, and so are the credentials of any URL and bearer
 * tokens. What it cannot hide is a secret the app derives or prints in another form (encoded, split, hashed); `read:logs` is for
 * reading what an app is doing, and a token that must never see a secret should not read logs at all.
 */
export const MASK = "••••";

/** Values shorter than this are not masked: ports, flags and short words would blank out the whole log. */
export const MIN_MASKED_LENGTH = 8;

const PUBLIC_WORDS = new Set(["production", "development", "localhost", "staging", "undefined"]);

/** The distinct values worth hiding, longest first (so a longer value is never half-replaced by a shorter one inside it). */
export function maskableValues(values: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const v = raw.trim();
    if (v.length < MIN_MASKED_LENGTH || /^\d+$/.test(v) || PUBLIC_WORDS.has(v.toLowerCase())) continue;
    out.add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// `scheme://user:password@` — the password part, whatever it is. The scheme is bounded (real ones are a few characters): an
// unbounded `[a-z0-9+.-]*` rescans the whole run from every word boundary inside it, quadratic on a long `a.a.a.…` line.
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:)[^\s@/]+@/gi;
// `Bearer <token>`
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;

/** The log text with every known value, URL credential and bearer token replaced by MASK. */
export function maskLogText(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) if (out.includes(v)) out = out.split(v).join(MASK);
  if (out.includes("://")) out = out.replace(URL_CREDENTIAL, `$1${MASK}@`);
  return out.replace(BEARER, `$1${MASK}`);
}
