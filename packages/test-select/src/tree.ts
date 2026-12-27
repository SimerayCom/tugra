import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { typesOf } from "./functions";
import { sha } from "./util";

const parent = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));

/** The project's files at one moment, committed or not, each with a hash of its content. */
export class Tree {
  private readonly children = new Map<string, Set<string>>([["", new Set()]]);
  private readonly memo = new Map<string, string | null>();
  /** Repositories inside this one: Git lists the folder and nothing in it, so a change there would not be seen. */
  readonly unseen: string[] = [];

  /** `read` gives the text of a listed file. `disk` is the folder that also holds what Git ignores, when there is one. */
  constructor(readonly files: ReadonlyMap<string, string>, private readonly read: (path: string) => string, private readonly disk?: string) {
    for (const f of files.keys()) {
      for (let p = f; p; p = parent(p)) {
        const d = parent(p);
        const known = this.children.get(d);
        if (known?.has(p)) break;
        if (known) known.add(p);
        else this.children.set(d, new Set([p]));
      }
    }
  }

  static read(root: string): Tree {
    const ls = (...a: string[]): string[] => execFileSync("git", ["-C", root, "ls-files", "-z", ...a], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
    const files = new Map<string, string>();
    const unseen: string[] = [];
    for (const f of new Set([...ls("-c"), ...ls("-o", "--exclude-standard")].sort())) {
      const at = join(root, f);
      const st = lstatSync(at, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) files.set(f, sha(`link:${readlinkSync(at)}\n${existsSync(at) && statSync(at).isFile() ? sha(readFileSync(at)) : ""}`));
      else if (st?.isFile()) files.set(f, sha(Buffer.concat([Buffer.from(st.mode & 0o111 ? "x:" : "f:"), readFileSync(at)])));
      else if (st?.isDirectory()) unseen.push(f.replace(/\/$/, ""));
    }
    const tree = new Tree(files, (p) => readFileSync(join(root, p), "utf8"), root);
    tree.unseen.push(...unseen);
    return tree;
  }

  has(path: string): boolean {
    return this.files.has(path);
  }
  isDir(path: string): boolean {
    return this.children.has(path);
  }
  text(path: string): string {
    return this.read(path);
  }
  /** Files and folders right in a folder; "" is the project itself. */
  names(dir: string): string[] {
    return [...(this.children.get(dir) ?? [])];
  }
  under(dir: string): string[] {
    const out: string[] = [];
    const queue = [dir];
    while (queue.length) for (const c of this.children.get(queue.pop()!) ?? []) (this.children.has(c) ? queue : out).push(c);
    return out;
  }

  /** What lies at a path Git does not list (a local .env, say): its content, "dir", or null. */
  private ignored(path: string): string | null {
    if (this.disk === undefined) return null;
    const at = join(this.disk, path);
    const st = statSync(at, { throwIfNoEntry: false });
    return !st ? null : st.isDirectory() ? "dir" : st.isFile() ? sha(readFileSync(at)) : "other";
  }

  /** The files right in a folder that Git does not list. */
  ignoredIn(path: string): string[] {
    const at = this.disk === undefined ? undefined : join(this.disk, path);
    if (at === undefined || !statSync(at, { throwIfNoEntry: false })?.isDirectory()) return [];
    return readdirSync(at, { withFileTypes: true }).filter((e) => !e.isDirectory() && e.name !== ".DS_Store").map((e) => (path ? `${path}/${e.name}` : e.name)).filter((p) => !this.has(p)).sort();
  }

  /** The names in a folder as a test that lists it sees them, with those Git ignores; null when there is no folder. */
  private listing(path: string): string | null {
    const known = this.children.get(path);
    const names = [...(known ?? [])].map((c) => c + (this.isDir(c) ? "/" : ""));
    const at = this.disk === undefined ? undefined : join(this.disk, path);
    const there = at !== undefined && statSync(at, { throwIfNoEntry: false })?.isDirectory();
    if (!known && !there) return null;
    if (there) for (const n of readdirSync(at)) if (n !== ".DS_Store" && !known?.has(path ? `${path}/${n}` : n)) names.push(n);
    return sha(names.sort().join("\n"));
  }

  /**
   * The present value of one recorded input, to compare with the value it had:
   *  m:path  content of a module (its functions can narrow a difference down)
   *  f:path  content of a file that was read
   *  e:path  whether there is a file, a folder or nothing
   *  d:path  the names in a folder
   *  s:path  names and contents of everything below a folder
   *  i:path  names and contents of the files right in a folder that Git ignores
   *  y:path  the types a source file has for others
   *  b:path  the names an import of `path` could find, whatever the extension
   */
  value(key: string): string | null {
    let v = this.memo.get(key);
    if (v === undefined) this.memo.set(key, (v = this.look(key[0], key.slice(2))));
    return v;
  }
  private look(kind: string, path: string): string | null {
    switch (kind) {
      case "m":
      case "f":
        return this.files.get(path) ?? this.ignored(path);
      case "e":
        return this.has(path) ? "file" : this.isDir(path) ? "dir" : this.ignored(path) === null ? null : "ignored";
      case "d":
        return this.listing(path);
      case "s":
        return this.isDir(path) ? sha(this.under(path).map((f) => `${f} ${this.files.get(f)}`).sort().join("\n")) : (this.files.get(path) ?? null);
      case "i":
        return sha(this.ignoredIn(path).map((f) => `${f} ${this.ignored(f)}`).join("\n"));
      case "y":
        return this.has(path) ? sha(typesOf(this.text(path), path)) : null;
      case "b": {
        const name = path.slice(path.lastIndexOf("/") + 1);
        return [...(this.children.get(parent(path)) ?? [])].map((c) => c.slice(c.lastIndexOf("/") + 1)).filter((n) => n === name || (n.startsWith(name + ".") && /^\.[^.]+$/.test(n.slice(name.length)))).sort().join("\n");
      }
      default:
        throw new Error(`unknown input ${kind}:${path}`);
    }
  }
}

