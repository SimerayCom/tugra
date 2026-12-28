/**
 * A reader for TOML 1.0 documents (fly.toml, railway.toml). Every scalar comes back as the TEXT that was written (`1.10` stays "1.10", `true`
 * is "true"): the values end up in environment variables and settings, where a rounded number would be a different value. Tables have no
 * prototype, so no key can reach one. Errors carry a line number and never the text of the file, which may hold secrets.
 */
export class TomlError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
    this.name = "TomlError";
  }
}

export type TomlTable = Record<string, unknown>;

const MAX_DEPTH = 32;
const BARE_KEY = /[A-Za-z0-9_-]/;
const NUMBER = /^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|inf|nan)$/;
const DATE = /^\d{4}-\d\d-\d\d(?:[Tt]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?$/;
const TIME = /^\d\d:\d\d:\d\d(?:\.\d+)?$/;

const table = (): TomlTable => Object.create(null) as TomlTable;
const isTable = (v: unknown): v is TomlTable => typeof v === "object" && v !== null && !Array.isArray(v);

class Parser {
  private pos = 0;
  private readonly root = table();
  /** Tables a `[header]` has opened, and inline tables and arrays: none of them may be opened or added to again. */
  private readonly opened = new WeakSet<object>();
  private readonly sealed = new WeakSet<object>();

  constructor(private readonly src: string) {}

  run(): TomlTable {
    let current = this.root;
    for (;;) {
      this.skipBlank();
      if (this.pos >= this.src.length) return this.root;
      if (this.src[this.pos] === "[") current = this.header();
      else {
        const path = this.key();
        this.expect("=");
        this.skipSpace();
        this.assign(current, path, this.value(0));
      }
      this.endOfLine();
    }
  }

  private fail(message: string): never {
    let line = 1;
    for (let i = 0; i < this.pos && i < this.src.length; i++) if (this.src[i] === "\n") line++;
    throw new TomlError(message, line);
  }

  private skipSpace(): void {
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t") this.pos++;
  }

  private skipComment(): void {
    if (this.src[this.pos] === "#") while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
  }

  /** Spaces, line ends and comments. */
  private skipBlank(): void {
    for (;;) {
      this.skipSpace();
      this.skipComment();
      const c = this.src[this.pos];
      if (c === "\n" || c === "\r") this.pos++;
      else return;
    }
  }

  private endOfLine(): void {
    this.skipSpace();
    this.skipComment();
    if (this.src[this.pos] === "\r") this.pos++;
    if (this.pos < this.src.length && this.src[this.pos] !== "\n") this.fail("unexpected text after a value");
  }

  private expect(c: string): void {
    this.skipSpace();
    if (this.src[this.pos] !== c) this.fail(`expected ${c}`);
    this.pos++;
  }

  private header(): TomlTable {
    this.pos++;
    const many = this.src[this.pos] === "[";
    if (many) this.pos++;
    const path = this.key();
    this.expect("]");
    if (many) {
      if (this.src[this.pos] !== "]") this.fail("expected ]");
      this.pos++;
    }
    let at = this.root;
    for (const part of path.slice(0, -1)) at = this.step(at, part);
    const last = path[path.length - 1];
    const next = at[last];
    if (many) {
      if (next !== undefined && (!Array.isArray(next) || this.sealed.has(next))) this.fail("this name already has another value");
      const list = (next as TomlTable[] | undefined) ?? [];
      const row = table();
      list.push(row);
      at[last] = list;
      return row;
    }
    if (next === undefined) {
      const made = table();
      this.opened.add(made);
      at[last] = made;
      return made;
    }
    if (!isTable(next) || this.sealed.has(next) || this.opened.has(next)) this.fail("this table is written twice");
    this.opened.add(next);
    return next;
  }

  private step(at: TomlTable, part: string): TomlTable {
    const next = at[part];
    if (next === undefined) return (at[part] = table()) as TomlTable;
    const target = Array.isArray(next) ? next[next.length - 1] : next;
    if (this.sealed.has(next as object) || !isTable(target) || this.sealed.has(target)) this.fail("this name already has another value");
    return target;
  }

  private assign(at: TomlTable, path: string[], value: unknown): void {
    let t = at;
    for (const part of path.slice(0, -1)) {
      if (Array.isArray(t[part])) this.fail("this name already has another value");
      t = this.step(t, part);
    }
    const last = path[path.length - 1];
    if (t[last] !== undefined) this.fail("this name is written twice");
    t[last] = value;
  }

  private key(): string[] {
    const path: string[] = [];
    for (;;) {
      this.skipSpace();
      const c = this.src[this.pos];
      if (c === '"' || c === "'") path.push(this.line(c));
      else {
        const from = this.pos;
        while (this.pos < this.src.length && BARE_KEY.test(this.src[this.pos])) this.pos++;
        if (this.pos === from) this.fail("expected a name");
        path.push(this.src.slice(from, this.pos));
      }
      if (path.length > MAX_DEPTH) this.fail("nested too deeply");
      this.skipSpace();
      if (this.src[this.pos] !== ".") return path;
      this.pos++;
    }
  }

  private value(depth: number): unknown {
    if (depth > MAX_DEPTH) this.fail("nested too deeply");
    const c = this.src[this.pos];
    if (c === '"' || c === "'") return this.src.startsWith(c.repeat(3), this.pos) ? this.block(c) : this.line(c);
    if (c === "[") return this.array(depth);
    if (c === "{") return this.inline(depth);
    const from = this.pos;
    while (this.pos < this.src.length && !/[\s,\]}#]/.test(this.src[this.pos])) this.pos++;
    let word = this.src.slice(from, this.pos);
    if (/^\d{4}-\d\d-\d\d$/.test(word) && /^ \d\d:\d\d:\d\d/.test(this.src.slice(this.pos, this.pos + 9))) {
      const rest = this.pos + 1;
      this.pos = rest;
      while (this.pos < this.src.length && !/[\s,\]}#]/.test(this.src[this.pos])) this.pos++;
      word = `${word}T${this.src.slice(rest, this.pos)}`;
    }
    if (word === "true" || word === "false" || NUMBER.test(word) || DATE.test(word) || TIME.test(word)) return word;
    return this.fail("this value cannot be read");
  }

  private array(depth: number): unknown[] {
    this.pos++;
    const out: unknown[] = [];
    this.sealed.add(out);
    for (;;) {
      this.skipBlank();
      if (this.src[this.pos] === "]") break;
      out.push(this.value(depth + 1));
      this.skipBlank();
      if (this.src[this.pos] === ",") this.pos++;
      else if (this.src[this.pos] !== "]") this.fail("this list is not closed");
    }
    this.pos++;
    return out;
  }

  private inline(depth: number): TomlTable {
    this.pos++;
    const out = table();
    this.skipSpace();
    if (this.src[this.pos] !== "}") {
      for (;;) {
        const path = this.key();
        this.expect("=");
        this.skipSpace();
        this.assign(out, path, this.value(depth + 1));
        this.skipSpace();
        if (this.src[this.pos] === "}") break;
        if (this.src[this.pos] !== ",") this.fail("this table is not closed");
        this.pos++;
      }
    }
    this.pos++;
    this.sealed.add(out);
    return out;
  }

  /** A one-line string, or a quoted name. */
  private line(quote: string): string {
    this.pos++;
    let out = "";
    for (;;) {
      const c = this.src[this.pos];
      if (c === undefined || c === "\n") this.fail("this text is not closed");
      if (c === quote) {
        this.pos++;
        return out;
      }
      out += c === "\\" && quote === '"' ? this.escape() : this.take();
    }
  }

  /** A text of several lines between three quotes. */
  private block(quote: string): string {
    const end = quote.repeat(3);
    this.pos += 3;
    if (this.src[this.pos] === "\r") this.pos++;
    if (this.src[this.pos] === "\n") this.pos++;
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) this.fail("this text is not closed");
      if (this.src.startsWith(end, this.pos)) {
        this.pos += 3;
        for (let extra = 0; extra < 2 && this.src[this.pos] === quote; extra++) out += this.take(); // `""""` closes with one quote kept
        return out;
      }
      if (this.src[this.pos] === "\\" && quote === '"') {
        const folded = /^\\[ \t]*\r?\n[ \t\r\n]*/.exec(this.src.slice(this.pos, this.pos + 4096));
        if (folded) this.pos += folded[0].length;
        else out += this.escape();
      } else out += this.take();
    }
  }

  private take(): string {
    return this.src[this.pos++];
  }

  private escape(): string {
    const c = this.src[this.pos + 1];
    this.pos += 2;
    const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    if (c !== undefined && Object.hasOwn(simple, c)) return simple[c];
    if (c !== "u" && c !== "U") this.fail("unknown escape");
    const hex = this.src.slice(this.pos, this.pos + (c === "u" ? 4 : 8));
    const code = /^(?:[0-9A-Fa-f]{4}|[0-9A-Fa-f]{8})$/.test(hex) ? Number.parseInt(hex, 16) : -1;
    if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail("unknown escape");
    this.pos += hex.length;
    return String.fromCodePoint(code);
  }
}

export function parseToml(text: string): TomlTable {
  return new Parser(text.replace(/^\uFEFF/, "")).run();
}
