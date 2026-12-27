import { posix } from "node:path";
import type { Tree } from "./tree";

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}
const join = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);
const parent = (p: string): string => (p.includes("/") ? posix.dirname(p) : "");
const manifest = (tree: Tree, dir: string): Manifest => {
  try {
    return (JSON.parse(tree.text(join(dir, "package.json"))) as Manifest | null) ?? {};
  } catch {
    return {}; // not a manifest
  }
};

/** The text of a file; nothing for one that cannot be read, such as a link that leads nowhere. */
export const textOf = (tree: Tree, f: string): string => {
  try {
    return tree.text(f);
  } catch {
    return "";
  }
};

const known = new WeakMap<Tree, Map<string, string>>();
/** The packages that are part of the project itself, by name, each with its folder ("" is the project). */
export function packages(tree: Tree): Map<string, string> {
  let l = known.get(tree);
  if (l) return l;
  known.set(tree, (l = new Map()));
  for (const f of tree.files.keys()) {
    if (posix.basename(f) !== "package.json") continue;
    const { name } = manifest(tree, parent(f));
    if (name && !l.has(name)) l.set(name, parent(f));
  }
  return l;
}

const TEXT = /(?:\.[cm]?[jt]sx?|(?:^|\/)tsconfig[^/]*\.json)$/;
const ENDS = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"];
const reached = new WeakMap<Tree, Map<string, string[]>>();

/**
 * What a thing built in package `dir` can be made of: the package, the project's packages it depends on, and what its files name
 * outside of it, each with what that rests on in turn. Inputs as they are recorded.
 */
export function builtFrom(tree: Tree, dir: string): string[] {
  let memo = reached.get(tree);
  if (!memo) reached.set(tree, (memo = new Map()));
  const had = memo.get(dir);
  if (had) return had;
  const out = new Set<string>();
  const seen = new Set<string>();
  const queue = [dir];
  while (queue.length) {
    const d = queue.pop()!;
    if (seen.has(d)) continue;
    seen.add(d);
    out.add(`s:${d}`);
    if (d === "") break; // the whole project: nothing is left to add
    const m = manifest(tree, d);
    for (const name of Object.keys({ ...m.dependencies, ...m.devDependencies, ...m.peerDependencies, ...m.optionalDependencies })) {
      const at = packages(tree).get(name);
      if (at) queue.push(at);
    }
    for (const f of tree.under(d)) {
      if (!TEXT.test(f)) continue;
      for (const [word] of textOf(tree, f).matchAll(/(?:\.\.\/)+[\w@.+-]+(?:\/[\w@.+-]+)*/g)) {
        const to = posix.join(posix.dirname(f), word);
        if (to.startsWith("..") || to === d || to.startsWith(d + "/")) continue;
        const file = ENDS.map((e) => to + e).find((p) => tree.has(p));
        if (!file && !tree.isDir(to)) continue;
        let p = file ? parent(file) : to;
        while (p && !tree.has(`${p}/package.json`)) p = parent(p);
        if (p) queue.push(p);
        else out.add(file ? `f:${file}` : `s:${to}`);
      }
    }
  }
  const l = [...out].sort();
  memo.set(dir, l);
  return l;
}
