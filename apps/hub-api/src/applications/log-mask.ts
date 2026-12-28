/**
 * Masked logs: what a token with `read:logs` but not `read:secrets` sees of an app's container logs. Every value the hub knows the
 * app holds as a secret (its own env, the team's shared variables, linked database URLs, build args and secrets, git and registry
 * credentials, external secret-store values, and what it was started with before a change: run-secrets.ts) is replaced wherever it appears, and so are the credentials of any URL and bearer
 * tokens. What it cannot hide is a secret the app derives or prints in another form (encoded, split, hashed); `read:logs` is for
 * reading what an app is doing, and a token that must never see a secret should not read logs at all.
 */
export const MASK = "••••";

/** Values shorter than this are not masked: ports, flags and short words would blank out the whole log. A value known to be a password or a
 *  secret (see {@link knownSecrets}) is masked from MIN_KNOWN_LENGTH on, but only where it stands alone. */
export const MIN_MASKED_LENGTH = 8;
export const MIN_KNOWN_LENGTH = 4;

const PUBLIC_WORDS = new Set(["production", "development", "localhost", "staging", "undefined"]);
const SHORT_PUBLIC_WORDS = new Set(["true", "false", "null", "none", "test", "local", "prod", "info", "debug", "warn", "error", "enabled"]);

/** A name that says its value is a secret (`DB_PASSWORD`, `API_KEY`, `sessionToken`). */
export const SECRET_WORD = /passw(?:or)?d|passphrase|secret|token|api[_.-]?key|private[_.-]?key|access[_.-]?key|credential|authorization|(?:^|[_.-])(?:pass|pwd|auth|key|dsn)(?:$|[_.-])/i;
export const CAMEL_KEY = /[a-z0-9](?:Key|Pass|Pwd|Auth)$/;

const URL_PASSWORD = /^[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:([^\s@/]+)@/i;

/** The password inside a value that is a URL, as written there and decoded. */
export function urlPasswords(values: Iterable<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const v of values) {
    const password = typeof v === "string" ? URL_PASSWORD.exec(v)?.[1] : undefined;
    if (!password) continue;
    out.push(password);
    try {
      out.push(decodeURIComponent(password));
    } catch {
      // not percent-encoded: it stands as written
    }
  }
  return out;
}

/**
 * Of variables that come from a secret store or a linked database: the values that are secrets for certain, so that a short or all-digit
 * password is hidden too. A whole path of a store also holds ports, flags and log levels: a value counts when its name says so, or when it
 * has six characters or more that are not all letters.
 */
export function knownSecrets(env: Readonly<Record<string, string>>): string[] {
  const named = Object.entries(env).filter(([k, v]) => SECRET_WORD.test(k) || CAMEL_KEY.test(k) || (v.length >= 6 && !/^\p{L}+$/u.test(v)));
  return [...named.map(([, v]) => v), ...urlPasswords(Object.values(env))];
}

/** Too short or too plain to be replaced anywhere: it is hidden only where no letter or digit touches it. */
const standsAlone = (v: string): boolean => v.length < MIN_MASKED_LENGTH || /^\d+$/.test(v);
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** `text` with every occurrence of the value `v` replaced by `to`. */
function replaceValue(text: string, v: string, to: string): string {
  if (!text.includes(v)) return text;
  if (!standsAlone(v)) return text.split(v).join(to);
  let out = "";
  let from = 0;
  for (let at = text.indexOf(v); at >= 0; at = text.indexOf(v, at)) {
    const end = at + v.length;
    if (WORD_CHAR.test(text[at - 1] ?? "") || WORD_CHAR.test(text[end] ?? "")) {
      at += 1;
      continue;
    }
    out += text.slice(from, at) + to;
    from = at = end;
  }
  return out + text.slice(from);
}

/**
 * The distinct values worth hiding, longest first (so a longer value is never half-replaced by a shorter one inside it). A value of
 * several lines (a PEM key, a JSON credential) is also hidden line by line: logs are stored and shown a line at a time, each with its own
 * time and stream in front, so the value never appears there in one piece. `known` are values that are secrets for certain: a short or
 * all-digit one is worth hiding too.
 */
export function maskableValues(values: Iterable<string | null | undefined>, known: Iterable<string | null | undefined> = []): string[] {
  const out = new Set<string>();
  const add = (raw: string, certain: boolean) => {
    const v = plainLogText(raw).trim();
    if (v.length < (certain ? MIN_KNOWN_LENGTH : MIN_MASKED_LENGTH) || PUBLIC_WORDS.has(v.toLowerCase())) return;
    if (certain ? SHORT_PUBLIC_WORDS.has(v.toLowerCase()) : /^\d+$/.test(v)) return;
    out.add(v);
  };
  for (const [list, certain] of [[values, false], [known, true]] as const) {
    for (const raw of list) {
      if (typeof raw !== "string") continue;
      add(raw, certain);
      // a line of a longer value is not itself known to be a secret
      if (/[\r\n]/.test(raw)) for (const line of raw.split(/\r?\n/)) add(line, false);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// `scheme://user:password@` — the password part, whatever it is. The scheme is bounded (real ones are a few characters): an
// unbounded `[a-z0-9+.-]*` rescans the whole run from every word boundary inside it, quadratic on a long `a.a.a.…` line.
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:)[^\s@/]+@/gi;
// The same for a password that itself holds a `/`, which ends a host but not every password. A port and its path (`host:443/@scope`) is not one.
const URL_CREDENTIAL_SLASH = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@[]{0,256}:)(?!\d{1,5}(?:[/?#,]|$))[^\s@"']{1,256}@/gi;
/** A token used as the user of a URL, without a password (`https://<token>@host`). */
export const URL_TOKEN_USER = /\b(https?:\/\/)[^\s/@:]{8,}@/gi;
// `?token=…`, `&X-Amz-Signature=…`: the value of a query parameter that signs a link in or opens it. A variable's name (`?token=${TOKEN}`) is no value.
const QUERY_SECRET =
  /([?&](?:access_token|refresh_token|id_token|auth_token|token|api[_-]?key|client_secret|secret|password|passwd|pwd|sig|signature|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential))=)(?!\$\{?[A-Za-z_])[^\s&"'#<>]+/gi;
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
  for (const v of values) out = replaceValue(out, v, GUARD + v);
  return plainLogText(out.replace(/Bearer(?=[ \t])/g, `${GUARD}$&`));
}

/**
 * The log text with every known value (from {@link maskableValues}), URL credential, secret query parameter and bearer token replaced by MASK. It comes back as plain
 * text: the codes go before the first value is hidden, or a short value would be hidden inside a longer one that a code splits.
 */
export function maskLogText(text: string, values: readonly string[]): string {
  let out = plainTextWith(text, values);
  for (const v of values) out = replaceValue(out, v, MASK);
  if (out.includes("://") && out.includes("@")) out = out.replace(URL_CREDENTIAL, `$1${MASK}@`).replace(URL_CREDENTIAL_SLASH, `$1${MASK}@`).replace(URL_TOKEN_USER, `$1${MASK}@`);
  if (/[?&]/.test(out)) out = out.replace(QUERY_SECRET, `$1${MASK}`);
  return out.replace(BEARER, `$1${MASK}`);
}
