/**
 * The message of an error without what changes from one time to the next: numbers, ids, addresses, times. Two messages that read the same
 * afterwards are taken for the same error when there is no stack trace to go by. Words in quotes stay: they often are the name of a column,
 * a field or a file, which tells two errors apart.
 */
const MAX = 200;

// every pattern is bounded or stops at a blank, so a long message costs no more than its length
const CHANGING: readonly [RegExp, string][] = [
  [/\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s"'<>)\]]+/gi, "<url>"],
  [/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, "<email>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>"],
  [/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, "<time>"],
  [/\b0x[0-9a-f]+\b/gi, "<id>"],
  [/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?![\w.])/g, "<ip>"],
  // a run of letters and digits mixed is an id; a word is not, and neither is `utf8` or `sha256`
  [/\b(?=[a-z_-]*\d)(?=[\d_-]*[a-z])[a-z0-9_-]{16,}\b/gi, "<id>"],
  [/\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}\b/gi, "<id>"],
  [/(?<!\w)[+-]?\d+(?:[.,]\d+)*/g, "<n>"],
];

export function simplifyMessage(message: string): string {
  let out = message.slice(0, 2_000).split(/\r?\n/, 1)[0]!;
  for (const [pattern, name] of CHANGING) out = out.replace(pattern, name);
  return out.replace(/\s+/g, " ").trim().slice(0, MAX);
}
