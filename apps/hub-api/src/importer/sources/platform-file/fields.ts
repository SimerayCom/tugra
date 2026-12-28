import { NOTE_LEVELS, type FileNote, type NoteCode } from "./model";

const MAX_NOTES = 200;
const MAX_FIELD = 120;

/** A file that cannot be read. The message is fixed text: it never quotes the file. */
export class PlatformFileError extends Error {
  constructor(
    readonly code: "file_broken" | "file_too_large" | "file_unknown" | "mixed_platforms" | "nothing_found",
    readonly file?: string,
    readonly line?: number,
  ) {
    super(`${code}${file ? `: ${file}` : ""}${line ? ` (line ${line})` : ""}`);
    this.name = "PlatformFileError";
  }
}

/** The report of what was left out. One line per field and reason. */
export class Notes {
  private readonly seen = new Set<string>();
  private readonly rows: FileNote[] = [];
  private more = 0;

  add(field: string, code: NoteCode): void {
    // eslint-disable-next-line no-control-regex
    const name = field.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_FIELD);
    const id = `${code}\n${name}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (this.rows.length < MAX_NOTES) this.rows.push({ field: name, code });
    else this.more++;
  }

  /** Warnings first, in the order they were found. */
  list(): FileNote[] {
    const rows = [...this.rows].sort((a, b) => Number(NOTE_LEVELS[a.code] === "info") - Number(NOTE_LEVELS[b.code] === "info"));
    return this.more ? [...rows, { field: `+${this.more}`, code: "too_many" }] : rows;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A scalar as text. YAML and TOML files are read with every scalar as text, a JSON file has real numbers and switches. */
function scalar(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

/**
 * One table of a file. Every name that is read is remembered, so {@link done} can report the names nobody asked for: a setting this reader
 * does not know is listed, never dropped quietly.
 */
export class Fields {
  private readonly read = new Set<string>();

  private constructor(
    private readonly obj: Record<string, unknown>,
    readonly path: string,
    readonly notes: Notes,
  ) {}

  static of(value: unknown, path: string, notes: Notes): Fields | null {
    return isObject(value) ? new Fields(value, path, notes) : null;
  }

  at(key: string): string {
    return this.path ? `${this.path}.${key}` : key;
  }

  /** The raw value of a name; undefined when it is absent or empty. */
  raw(key: string): unknown {
    this.read.add(key);
    const v = Object.hasOwn(this.obj, key) ? this.obj[key] : undefined;
    return v === null || v === "" || v === "~" || v === "null" ? undefined : v;
  }

  names(): string[] {
    return Object.keys(this.obj);
  }

  text(key: string): string | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    const s = scalar(v);
    if (s === undefined) this.notes.add(this.at(key), "invalid_value");
    return s;
  }

  number(key: string): number | undefined {
    const s = this.text(key);
    if (s === undefined) return undefined;
    const n = /^-?[\d_]+(\.[\d_]+)?$/.test(s) ? Number(s.replace(/_/g, "")) : Number.NaN;
    if (Number.isFinite(n)) return n;
    this.notes.add(this.at(key), "invalid_value");
    return undefined;
  }

  /** Seconds, from a number or a duration such as `15s`, `1m30s`, `500ms`. */
  seconds(key: string): number | undefined {
    const s = this.text(key);
    if (s === undefined) return undefined;
    const n = secondsOf(s);
    if (n === undefined) this.notes.add(this.at(key), "invalid_value");
    return n;
  }

  flag(key: string): boolean | undefined {
    const s = this.text(key)?.toLowerCase();
    if (s === undefined) return undefined;
    if (["true", "yes", "on"].includes(s)) return true;
    if (["false", "no", "off"].includes(s)) return false;
    this.notes.add(this.at(key), "invalid_value");
    return undefined;
  }

  child(key: string): Fields | null {
    const v = this.raw(key);
    const c = Fields.of(v, this.at(key), this.notes);
    if (v !== undefined && !c) this.notes.add(this.at(key), "invalid_value");
    return c;
  }

  /** The tables of a list. One table without a list counts as a list of one (`[mounts]` and `[[mounts]]`). */
  children(key: string): Fields[] {
    const v = this.raw(key);
    if (v === undefined) return [];
    const rows = Array.isArray(v) ? v : [v];
    const out: Fields[] = [];
    rows.forEach((row, i) => {
      const path = `${this.at(key)}[${i}]`;
      const c = Fields.of(row, path, this.notes);
      if (c) out.push(c);
      else this.notes.add(path, "invalid_value");
    });
    return out;
  }

  /** A list of texts; a single text counts as a list of one. */
  texts(key: string): string[] {
    const v = this.raw(key);
    if (v === undefined) return [];
    const out: string[] = [];
    for (const row of Array.isArray(v) ? v : [v]) {
      const s = scalar(row);
      if (s === undefined) this.notes.add(this.at(key), "invalid_value");
      else if (s !== "") out.push(s);
    }
    return out;
  }

  /** Name = text pairs of a table (environment variables): an empty text is a value here. */
  pairs(): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const key of this.names()) {
      this.read.add(key);
      const s = this.obj[key] === null ? "" : scalar(this.obj[key]);
      if (s === undefined) this.notes.add(this.at(key), "invalid_value");
      else out.push([key, s]);
    }
    return out;
  }

  /** The text of a name, also when it is empty; undefined only when it is absent or not a text. */
  exact(key: string): string | undefined {
    this.read.add(key);
    return Object.hasOwn(this.obj, key) ? scalar(this.obj[key]) : undefined;
  }

  has(key: string): boolean {
    return Object.hasOwn(this.obj, key) && this.obj[key] !== null && this.obj[key] !== "";
  }

  /** Report the names among `keys` that the file uses. */
  skip(code: NoteCode, ...keys: string[]): void {
    for (const key of keys) {
      this.read.add(key);
      if (this.has(key)) this.notes.add(this.at(key), code);
    }
  }

  /** These names carry nothing (a title, a schema address): no line for them. */
  ignore(...keys: string[]): void {
    for (const key of keys) this.read.add(key);
  }

  done(): void {
    for (const key of this.names()) if (!this.read.has(key)) this.notes.add(this.at(key), "unknown_field");
  }
}

export function secondsOf(s: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(s.trim());
  if (!m || !m.slice(1).some((p) => p !== undefined)) return undefined;
  const total = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 1000;
  return total === 0 ? 0 : Math.max(1, Math.round(total));
}

/** Megabytes, from `512`, `512mb` or `1gb`. */
export function megabytesOf(s: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*(m|mb|mib|g|gb|gib)?$/i.exec(s.trim());
  if (!m) return undefined;
  return Math.round(Number(m[1]) * (m[2]?.toLowerCase().startsWith("g") ? 1024 : 1));
}

/**
 * The words of a command, as a shell would split them: quotes and backslashes are followed, nothing is expanded. A command that uses the shell
 * (`&&`, `$PORT`, `|`) goes to `sh -c` whole.
 */
export function argvOf(command: string): string[] {
  const text = command.trim();
  const words: string[] = [];
  let word: string | null = null;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (quote === '"' && (c === "$" || c === "`")) return ["sh", "-c", text];
      else if (quote === '"' && c === "\\" && /["\\$`]/.test(text[i + 1] ?? "")) word = (word ?? "") + text[++i];
      else word = (word ?? "") + c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (c === "\n") return ["sh", "-c", text];
      if (word !== null) words.push(word);
      word = null;
    } else if (c === "\\" && i + 1 < text.length) word = (word ?? "") + text[++i];
    else if (/[|&;<>()$`*?[\]{}~#!]/.test(c)) return ["sh", "-c", text];
    else word = (word ?? "") + c;
  }
  if (quote) return ["sh", "-c", text];
  if (word !== null) words.push(word);
  // `NODE_ENV=production node server.js` sets a variable: only a shell does that
  return words[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) ? ["sh", "-c", text] : words;
}
