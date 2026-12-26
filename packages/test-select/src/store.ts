import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Summary } from "./functions";
import { sha } from "./util";

/** What is remembered of the last full look at one test file. */
export interface TestRecord {
  /** Shared inputs the whole suite depends on, by name. */
  shared: Record<string, string | null>;
  at: string;
  commit: string | null;
  status: "passed" | "failed";
  /** When it last failed and then passed on the same files; such a test is not trusted for a while, whatever it says next. */
  unstable?: string;
  tests: number;
  ms: number;
  cpu: number | null;
  opaque: string | null;
  inputs: [key: string, value: string | null][];
  ran: Map<string, Set<string>>;
}

const FORMAT = 1;
interface Body {
  format: number;
  salt: string;
  strings: string[];
  sources: Record<string, Summary>;
  tests: Record<string, Omit<TestRecord, "inputs" | "ran"> & { inputs: number[]; ran: Record<string, number[]> }>;
}

/** The memory of one suite: one compressed file. A damaged one counts as empty, so everything runs. */
export class Store {
  /** When the newest record was made, and on which commit. */
  get last(): Pick<TestRecord, "at" | "commit"> | null {
    let l: TestRecord | null = null;
    for (const r of this.tests.values()) if (!l || r.at > l.at) l = r;
    return l && { at: l.at, commit: l.commit };
  }
  readonly tests = new Map<string, TestRecord>();
  /** The recorded versions of source files, by path and content. */
  readonly sources = new Map<string, Summary>();
  salt = randomBytes(12).toString("hex");
  damaged = false;

  constructor(readonly file: string) {}

  static open(dir: string, suite: string): Store {
    const s = new Store(join(dir, `${suite}.json.gz`));
    if (!existsSync(s.file)) return s;
    try {
      const { check, body } = JSON.parse(gunzipSync(readFileSync(s.file)).toString()) as { check: string; body: string };
      if (check !== sha(body)) throw new Error("check");
      const b = JSON.parse(body) as Body;
      if (b.format !== FORMAT) throw new Error("format");
      s.salt = b.salt;
      for (const [k, v] of Object.entries(b.sources)) s.sources.set(k, v);
      for (const [t, r] of Object.entries(b.tests)) {
        const inputs: TestRecord["inputs"] = [];
        for (let i = 0; i < r.inputs.length; i += 2) inputs.push([b.strings[r.inputs[i]], r.inputs[i + 1] < 0 ? null : b.strings[r.inputs[i + 1]]]);
        s.tests.set(t, { ...r, inputs, ran: new Map(Object.entries(r.ran).map(([f, l]) => [f, new Set(l.map((i) => b.strings[i]))])) });
      }
    } catch {
      s.tests.clear();
      s.sources.clear();
      s.damaged = true;
    }
    return s;
  }

  static sourceKey(path: string, hash: string): string {
    return `${path}@${hash}`;
  }

  save(): void {
    const strings: string[] = [];
    const at = new Map<string, number>();
    const index = (s: string | null): number => {
      if (s === null) return -1;
      let i = at.get(s);
      if (i === undefined) {
        at.set(s, (i = strings.length));
        strings.push(s);
      }
      return i;
    };
    const sources: Body["sources"] = {};
    const tests: Body["tests"] = {};
    for (const [t, r] of [...this.tests].sort(([a], [b]) => (a < b ? -1 : 1))) {
      for (const [k, v] of r.inputs) {
        const key = Store.sourceKey(k.slice(2), v ?? "");
        const s = k.startsWith("m:") ? this.sources.get(key) : undefined;
        if (s) sources[key] = s;
      }
      tests[t] = { ...r, inputs: r.inputs.flatMap(([k, v]) => [index(k), index(v)]), ran: Object.fromEntries([...r.ran].map(([f, l]) => [f, [...l].map(index)])) };
    }
    const body = JSON.stringify({ format: FORMAT, salt: this.salt, strings, sources, tests } satisfies Body);
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}`;
    writeFileSync(tmp, gzipSync(JSON.stringify({ check: sha(body), body })));
    renameSync(tmp, this.file);
  }
}
