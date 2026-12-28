import { isMap, isPair, isScalar, isSeq, parseAllDocuments, visit, type Document, type Pair, type Scalar } from "yaml";
import { isSecretName, maskDeploymentText } from "../../applications/deployment-log-mask";
import { MASK, maskableValues, maskLogText, plainLogText, urlPasswords } from "../../applications/log-mask";

/** Stands in the file where a secret was. It is no valid value on purpose: whoever applies the file has to fill it in. */
export const HIDDEN = "<hidden>";

/** Names of secrets that do not look like one: Redis has its own words for a password. */
const OTHER_SECRET_NAMES = /requirepass|masterauth/i;
/** `DB_PASSWORD_FILE`, `--token-file`, `--password-stdin`: where the secret is, not the secret. */
const POINTS_TO_ONE = /(?:[_.-](?:file|path|stdin)|File|Path)$|[_-]FILE$/;
const secretName = (name: string): boolean => !POINTS_TO_ONE.test(name) && (isSecretName(name) || OTHER_SECRET_NAMES.test(name));
const REDIS_PASSWORD = /(\b(?:requirepass|masterauth)["']?(?:[ \t]*[=:][ \t]*|[ \t]+))("[^"\n]*"|'[^'\n]*'|[^\s"',\]]+)/gi;
/** A password hash as a proxy or a web server keeps it (`user:$2y$…`), also with the dollars doubled for a compose file. */
const PASSWORD_HASH = /\$\$?(?:apr1|2[abxy]|1|5|6|argon2(?:id?|d))\$[^\s"',]+/g;
/** Not a value but where it comes from (`${NAME}`, `${NAME:?required}`), or a switch. */
const NO_SECRET = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*(?::?\?[^}]*)?\}?|true|false|yes|no|on|off)?$/i;
const FILE_POINTER = /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+(?:[_-]FILE|[_-]file)["']?[ \t]*[:=][ \t]*["']?\/[A-Za-z0-9_./-]+/g;

/** One word with a long part of letters and digits (a key, a token, a hook address): generated, so most likely a secret. */
const looksGenerated = (v: string): boolean => !/\s/.test(v) && v.split(/[./:?&]/).some((part) => part.length >= 16 && /^[A-Za-z0-9+=_~-]+$/.test(part) && ((/[a-z]/.test(part) && /[A-Z]/.test(part) && /\d/.test(part)) || (/[A-Za-z]/.test(part) && /(?:\d\D*){4}/.test(part))));
/** Passwords that are the name of the program or its first account: hiding the word would hide the image and the user everywhere. */
const PLAIN_WORDS = /^(?:postgres|mysql|mariadb|mongo|redis|root|admin)$/i;

/**
 * The values to look for in the texts of a project. `variables`: only those that are a secret by their name or their looks, because a plain
 * value (`postgres`, `/data`) also stands in a compose file for other reasons. `certain`: secrets whatever they look like.
 */
export function secretValues(variables: Iterable<readonly [string, string]>, certain: Iterable<string | null | undefined>): string[] {
  const all = [...variables].filter(([, v]) => typeof v === "string");
  const named = all.filter(([k, v]) => !NO_SECRET.test(v.trim()) && (secretName(k) || looksGenerated(v.trim()))).map(([, v]) => v);
  const sure = [...certain].filter((v): v is string => typeof v === "string");
  return maskableValues([], [...named, ...sure, ...urlPasswords([...all.map(([, v]) => v), ...sure])]).filter((v) => !PLAIN_WORDS.test(v));
}

/** For fields that are no free text (an image, a path): only the values that cannot be there for another reason, and logins in addresses. */
export function hideInField(value: unknown, values: readonly string[]): unknown {
  if (typeof value === "string") return settle(value, maskLogText(value, values.filter((v) => v.length >= 8 && /\d/.test(v) && /[A-Za-z]/.test(v))));
  if (Array.isArray(value)) return value.map((x) => hideInField(x, values));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideInField(v, values)]));
  return value;
}

/** `masked` with this file's word for a secret; the text as it was written when only colour codes are gone from it. */
const settle = (text: string, masked: string): string => (masked === plainLogText(text) ? text : masked.split(MASK).join(HIDDEN));

/** One word after another: known values, logins in addresses, private keys, password hashes and what is assigned to a secret-looking name. */
function hideInWords(text: string, values: readonly string[]): string {
  const kept: string[] = [];
  const open = text.replace(FILE_POINTER, (m) => (values.some((v) => m.includes(v)) ? m : `\uE000${kept.push(m) - 1}\uE001`));
  const masked = maskDeploymentText(open, values)
    .replace(REDIS_PASSWORD, (all, before: string, value: string) => (NO_SECRET.test(value.replace(/^["']|["']$/g, "")) ? all : before + MASK))
    .replace(PASSWORD_HASH, MASK);
  return settle(open, masked).replace(/\uE000(\d+)\uE001/g, (all, i: string) => kept[Number(i)] ?? all);
}

/** Where a line `NAME=value` or `NAME: value` has its value. */
const LINE = /^([ \t]*)(?:export[ \t]+)?["']?([A-Za-z0-9_.-]+)["']?[ \t]*[:=][ \t]*/gm;
/** A quoted value of several lines, up to a quote that ends its line. */
const SEVERAL_LINES = /"[^"]*"(?=[ \t]*(?:\n|$))|'[^']*'(?=[ \t]*(?:\n|$))/y;
/** A Dockerfile's `ENV NAME value`. */
const SPACED = /^([ \t]*(?:ENV|ARG)[ \t]+([A-Za-z0-9_.-]+)[ \t]+)(\S[^\n]*)/gim;
const noSecret = (value: string): boolean => NO_SECRET.test(value.trim().replace(/^["']|["']$/g, ""));
const hideSpaced = (text: string): string => text.replace(SPACED, (all: string, before: string, name: string, value: string) => (secretName(name) && !noSecret(value) ? before + HIDDEN : all));

/** The end of the lines below `from` that are indented deeper than `indent`: a block, or a value that began on the next line. */
function endOfDeeper(text: string, from: number, indent: string): number {
  let end = from;
  while (end < text.length) {
    const nl = text.indexOf("\n", end + 1);
    const line = text.slice(end + 1, nl < 0 ? undefined : nl);
    if (line.trim() && !(line.startsWith(indent) && /^[ \t]/.test(line.slice(indent.length)))) break;
    end = nl < 0 ? text.length : nl;
  }
  return end;
}

/** The whole value after a secret's name, in a text that is no YAML or not quite: the rest of the line, a quoted text, or the lines below. */
function hideAssigned(text: string): string {
  let out = "";
  let at = 0;
  LINE.lastIndex = 0;
  for (let m = LINE.exec(text); m; m = LINE.exec(text)) {
    const from = m.index + m[0].length;
    const nl = text.indexOf("\n", from);
    const lineEnd = nl < 0 ? text.length : nl;
    LINE.lastIndex = Math.max(lineEnd, from);
    if (!secretName(m[2]!)) continue;
    const value = text.slice(from, lineEnd);
    let end = lineEnd;
    if (!value.trim() || /^[|>][-+0-9]*[ \t]*$/.test(value)) {
      const deeper = endOfDeeper(text, lineEnd, m[1]!);
      const first = text.slice(lineEnd, deeper).trim();
      // fields or a list below the name are looked at line by line
      if (!first || (!value.trim() && /^(?:- |[^\s:]+:(?:\s|$))/.test(first))) continue;
      end = deeper;
    } else {
      if (noSecret(value)) continue;
      SEVERAL_LINES.lastIndex = from;
      if (SEVERAL_LINES.test(text)) end = SEVERAL_LINES.lastIndex;
    }
    out += text.slice(at, from) + (value.trim() || /\s$/.test(m[0]) ? "" : " ") + HIDDEN;
    at = end;
    LINE.lastIndex = Math.max(end, from);
  }
  return out + text.slice(at);
}
const hideInLines = (text: string, values: readonly string[]): string => hideInWords(hideSpaced(hideAssigned(text)), values);

/** Does the word before it, a flag like `--password`, say that this one is a secret? */
const afterFlag = (before: unknown): boolean => typeof before === "string" && /^--?[A-Za-z][A-Za-z0-9_-]*$/.test(before) && secretName(before.replace(/^-+/, ""));
/** `NAME=value` as an item of a list: the item without its value when the name is a secret's. */
function withoutValue(item: string): string | null {
  const m = /^([A-Za-z0-9_.-]+)=([\s\S]*)$/.exec(item);
  return m && secretName(m[1]!) && !NO_SECRET.test(m[2]!.trim()) ? `${m[1]}=${HIDDEN}` : null;
}

const keyOf = (pair: unknown): string => (isPair(pair) && isScalar((pair as Pair).key) ? String(((pair as Pair).key as Scalar).value) : "");

/** The name a value belongs to: its key, that of its list, and of `{ name: X, value: … }` or `X: { value: … }` the X. */
function ownerOf(path: readonly unknown[]): string {
  const parent = path[path.length - 1];
  if (isSeq(parent)) return keyOf(path[path.length - 2]);
  const own = keyOf(parent);
  if (own !== "value" && own !== "default") return own;
  const map = path[path.length - 2];
  const named = isMap(map) ? map.items.find((p) => /^(?:name|key|variable)$/i.test(keyOf(p)) && isScalar(p.value)) : undefined;
  return named ? String((named.value as Scalar).value) : keyOf(path[path.length - 3]);
}

/** What the values of one document are judged with. */
interface Judge {
  values: readonly string[];
  /** Names a compose file gives its secrets: a list of them is no list of secrets. */
  declared: ReadonlySet<string>;
  /** Anchors that are used under a secret's name somewhere. */
  anchors: ReadonlySet<string>;
}

function judgeOf(doc: Document.Parsed, values: readonly string[]): Judge {
  const anchors = new Set<string>();
  visit(doc, {
    Alias(_key, node, path) {
      if (secretName(ownerOf(path))) anchors.add(node.source);
    },
  });
  const top = isMap(doc.contents) ? doc.contents.items.find((p) => keyOf(p) === "secrets")?.value : undefined;
  return { values, anchors, declared: new Set(isMap(top) ? top.items.map(keyOf) : []) };
}

/** What stands in the place of one value of a YAML text, or null when it stays. */
function replacement(node: Scalar, key: unknown, path: readonly unknown[], source: string, { values, declared, anchors }: Judge): string | null {
  const parent = path[path.length - 1];
  const at = isSeq(parent) && typeof key === "number" ? key : null;
  const name = ownerOf(path);
  const owner = at !== null && name === "secrets" && declared.has(String(node.value)) ? "" : node.anchor && anchors.has(node.anchor) ? "secret" : name;
  const { value } = node;
  const quoted = node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE";
  const block = node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED";
  const gone = block && source.endsWith("\n") ? `${HIDDEN}\n` : quoted ? `"${HIDDEN}"` : HIDDEN;
  if (typeof value === "number" || typeof value === "bigint") return secretName(owner) ? gone : null;
  if (typeof value !== "string") return null;
  if (NO_SECRET.test(value.trim())) return null;
  if (secretName(owner)) return gone;
  if (at !== null) {
    const before = (parent as { items: unknown[] }).items[at - 1];
    if (isScalar(before) && afterFlag(before.value)) return gone;
    const item = withoutValue(value);
    if (item !== null) return block && source.endsWith("\n") ? `${JSON.stringify(item)}\n` : JSON.stringify(item);
  }
  if (block) {
    const body = source.indexOf("\n") + 1;
    let out = hideInText(source.slice(body), values);
    if (source.endsWith("\n") && !out.endsWith("\n")) out += "\n"; // a key without its end took the line end along
    return out === source.slice(body) ? null : source.slice(0, body) + out;
  }
  const out = hideInText(value, values);
  return out === value ? null : JSON.stringify(out);
}

/** A private key in the comments between two values, its lines each with their `#`. */
const COMMENTED_KEY = /-----BEGIN[A-Z ]{0,40}PRIVATE KEY-----[^\n]*(?:\n[ \t]*#[^\n]*)*/g;

/**
 * A YAML or JSON text, value by value, so that a value of several words or lines goes as a whole and everything else stays as it was written,
 * comments and order included. Null when the text is no YAML with fields or a list in it.
 */
function hideInYaml(text: string, values: readonly string[]): string | null {
  let docs: Document.Parsed[];
  try {
    docs = [...parseAllDocuments(text, { logLevel: "silent", uniqueKeys: false })] as Document.Parsed[];
  } catch {
    return null;
  }
  if (!docs.length || docs.some((d) => d.errors.length > 0 || (d.contents !== null && isScalar(d.contents) && d.contents.value !== null)) || docs.every((d) => d.contents === null || isScalar(d.contents))) return null;
  const spans: Array<{ from: number; to: number; by: string | null }> = [];
  for (const doc of docs) {
    const judge = judgeOf(doc, values);
    visit(doc, {
      Scalar(key, node, path) {
        if (!node.range) return;
        const [from, to] = node.range;
        spans.push({ from, to, by: key === "key" ? null : replacement(node, key, path, text.slice(from, to), judge) });
      },
    });
  }
  spans.sort((a, b) => a.from - b.from);
  // comments stand between the values
  const between = (from: number, to?: number): string => text.slice(from, to).replace(COMMENTED_KEY, HIDDEN).replace(/(#+[ \t]*)([^\n]*)/g, (_all, mark: string, comment: string) => mark + hideInLines(comment, values));
  let out = "";
  let at = 0;
  for (const s of spans) {
    out += between(at, s.from) + (s.by ?? text.slice(s.from, s.to));
    at = s.to;
  }
  out += between(at);
  // what stands in a name or was folded over two lines
  return settle(out, maskLogText(out, values));
}

/** A text somebody wrote, without the secrets in it: a file by its structure when it is YAML or JSON, else line by line; a command word by word. */
export function hideInText(text: string, values: readonly string[]): string {
  if (/\n|^\s*[[{]/.test(text)) return hideInYaml(text, values) ?? hideInLines(text, values);
  return hideInWords(hideSpaced(text), values);
}

/** The same for JSON: every text in it, a value under a secret-looking name, and the word after a flag like `--password`. */
export function hideInJson(value: unknown, values: readonly string[], name = ""): unknown {
  if (typeof value === "string") {
    if (secretName(name.slice(name.lastIndexOf(".") + 1)) && !NO_SECRET.test(value.trim())) return HIDDEN;
    return hideInText(value, values);
  }
  if (Array.isArray(value)) {
    return value.map((x, i) => {
      if (typeof x === "string" && afterFlag(value[i - 1]) && !NO_SECRET.test(x.trim())) return HIDDEN;
      return (typeof x === "string" ? withoutValue(x) : null) ?? hideInJson(x, values, name);
    });
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideInJson(v, values, k)]));
  return value;
}
