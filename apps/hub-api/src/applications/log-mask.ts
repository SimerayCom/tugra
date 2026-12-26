/**
 * Masked logs: what a token with `read:logs` but not `read:secrets` sees of an app's container logs. Every value the hub knows the
 * app holds as a secret (its own env, the team's shared variables, linked database URLs, build args and secrets, git and registry
 * credentials, external secret-store values, and what it was started with before a change: run-secrets.ts) is replaced wherever it appears, and so are the credentials of any URL and bearer
 * tokens. What it cannot hide is a secret the app derives or prints in another form (encoded, split, hashed); `read:logs` is for
 * reading what an app is doing, and a token that must never see a secret should not read logs at all.
 */
export const MASK = "••••";

/** Values shorter than this are not masked: ports, flags and short words would blank out the whole log. */
export const MIN_MASKED_LENGTH = 8;

const PUBLIC_WORDS = new Set(["production", "development", "localhost", "staging", "undefined"]);

/**
 * The distinct values worth hiding, longest first (so a longer value is never half-replaced by a shorter one inside it). A value of
 * several lines (a PEM key, a JSON credential) is also hidden line by line: logs are stored and shown a line at a time, each with its own
 * time and stream in front, so the value never appears there in one piece.
 */
export function maskableValues(values: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const v = plainLogText(raw).trim();
    if (v.length < MIN_MASKED_LENGTH || /^\d+$/.test(v) || PUBLIC_WORDS.has(v.toLowerCase())) return;
    out.add(v);
  };
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    add(raw);
    if (/[\r\n]/.test(raw)) for (const line of raw.split(/\r?\n/)) add(line);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// `scheme://user:password@` — the password part, whatever it is. The scheme is bounded (real ones are a few characters): an
// unbounded `[a-z0-9+.-]*` rescans the whole run from every word boundary inside it, quadratic on a long `a.a.a.…` line.
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:)[^\s@/]+@/gi;
// `Bearer <token>`, on one line: the next line of a log is not the token (its time would be hidden instead)
const BEARER = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/g;

/* eslint-disable no-control-regex */
// Every pattern stops at the next escape character or line end, which keeps a line full of them linear. A window title, link or device string
// that nothing ends is not one: only its first characters go, never the rest of the line. The one-character forms are not read as codes after
// a character of the same range: that is text in the wrong encoding ("ş" becomes "\u00c5\u009f").
const TERMINAL_CODES: readonly RegExp[] = [
  /\u001b[\]PX^_][^\u0007\u001b\u009c\n]*(?:\u0007|\u009c|\u001b\\|(?=\u001b))/g, // window titles, links, device strings
  /(?<![\u0080-\u00ff])[\u0090\u0098\u009d-\u009f][^\u0007\u001b\u0090\u0098\u009c-\u009f\n]*(?:\u0007|\u009c|\u001b\\)/g,
  /(?:\u001b\[|(?<![\u0080-\u00ff])\u009b)[0-?]*[ -/]*[@-~]?/g, // colours, cursor movement; also one that a cut left unfinished
  /\u001b[ -/]*[0-~]?/g,
  /\\(?:u001b|x1b|033|e)\[[0-9;]{0,32}m/gi, // a colour written out, as a JSON logger does
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g,
];
const TERMINAL_HINT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\\(?:u001b|x1b|033|e)\[/i;
/* eslint-enable no-control-regex */

/** The text as it reads on a screen: without terminal codes and control characters (tab and line ends stay). */
export function plainLogText(text: string): string {
  return TERMINAL_HINT.test(text) ? TERMINAL_CODES.reduce((t, code) => t.replace(code, ""), text) : text;
}

/** Ends an unfinished code in front of a value; it is a control character, so it goes with the codes. */
const GUARD = "\u0000";

/** {@link plainLogText}, but a code that was cut short does not take the first character of a known value (or of "Bearer") for its own end. */
export function plainTextWith(text: string, values: readonly string[]): string {
  if (!TERMINAL_HINT.test(text)) return text;
  let out = text;
  for (const v of values) if (out.includes(v)) out = out.split(v).join(GUARD + v);
  return plainLogText(out.replace(/Bearer(?=[ \t])/g, `${GUARD}$&`));
}

/**
 * The log text with every known value (from {@link maskableValues}), URL credential and bearer token replaced by MASK. It comes back as plain
 * text: the codes go before the first value is hidden, or a short value would be hidden inside a longer one that a code splits.
 */
export function maskLogText(text: string, values: readonly string[]): string {
  let out = plainTextWith(text, values);
  for (const v of values) if (out.includes(v)) out = out.split(v).join(MASK);
  if (out.includes("://")) out = out.replace(URL_CREDENTIAL, `$1${MASK}@`);
  return out.replace(BEARER, `$1${MASK}`);
}
