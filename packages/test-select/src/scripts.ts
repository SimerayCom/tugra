import { posix } from "node:path";
import { textOf } from "./packages";
import type { Tree } from "./tree";

const NAMED = /\.(?:[cm]?[jt]sx?|sh|bash|zsh|ksh|py|rb|pl|php)$/;
const ENDS = ["", ".js", ".cjs", ".mjs", ".ts", ".json", ".sh", ".py"];
/** Ways to find the project, or a folder further up, without spelling the way out. */
const UPWARD = /--show-toplevel|dirname\s*["$(]+[^\n;=]{0,60}dirname|\.parent\.parent|\.parents\b/;
/** Something a program can be started from, as far as a name or the first line tells. */
const isScript = (tree: Tree, f: string): boolean => NAMED.test(f) || (!posix.basename(f).slice(1).includes(".") && textOf(tree, f).startsWith("#!"));
const folderOf = (p: string): string => (p.includes("/") ? posix.dirname(p) : "");

/** What a started script names: project files and folders, or the whole project when its way out of its own folder cannot be followed. */
function namedBy(tree: Tree, script: string): { files: string[]; folders: string[]; whole: boolean } {
  const text = textOf(tree, script);
  const dir = folderOf(script);
  const files = new Set<string>();
  const folders = new Set<string>();
  let whole = UPWARD.test(text);
  /** Whether there is something of that name; the project itself counts as the whole of it. */
  const take = (from: string, name: string, folder = true): boolean => {
    const p = posix.join(from || ".", name).replace(/\/$/, "");
    if (p === ".." || p.startsWith("../")) return false;
    if (p === ".") {
      whole = true;
      return true;
    }
    // a TypeScript file is imported by the name it has once it is compiled
    const file = [...ENDS.map((e) => p + e), p.replace(/\.([cm]?)js$/, ".$1ts")].find((f) => tree.has(f));
    if (file) files.add(file);
    else if (folder && tree.isDir(p)) folders.add(p);
    else return false;
    return true;
  };
  let steps = 0;
  for (const [word] of text.matchAll(/[\w@.+~/-]+/g)) {
    if (whole) break;
    if (!/[./]/.test(word)) continue;
    const parts = word.split("/").filter((s) => s && s !== ".");
    if (!parts.length) continue;
    const up = parts.indexOf("..");
    if (up >= 0) {
      // one step up counts as that folder; several, joined one by one, end nobody knows where
      if (parts.length === 1 && ++steps > 1) whole = true;
      else if (!take(dir, parts.slice(up).join("/"))) whole = true;
      continue;
    }
    // what stands before the name of a file can be a variable that holds a folder
    for (let i = 0; i < parts.length; i++) {
      const rest = parts.slice(i).join("/");
      if (take(dir, rest, word.includes("/")) || take("", rest, word.includes("/"))) break;
    }
  }
  files.delete(script);
  return { files: [...files], folders: [...folders], whole };
}

const known = new WeakMap<Tree, Map<string, string[]>>();
/** Inputs of a script besides its own folder: what it names, and what the scripts among that name in turn. */
export function scriptInputs(tree: Tree, script: string): string[] {
  let memo = known.get(tree);
  if (!memo) known.set(tree, (memo = new Map()));
  const had = memo.get(script);
  if (had) return had;
  const out = new Set<string>();
  const seen = new Set<string>();
  const queue = [script];
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f) || !tree.has(f) || !isScript(tree, f)) continue;
    seen.add(f);
    const { files, folders, whole } = namedBy(tree, f);
    if (whole) {
      out.clear();
      out.add("s:");
      break;
    }
    for (const p of files) out.add(`f:${p}`);
    for (const p of folders) out.add(`s:${p}`);
    queue.push(...files);
  }
  const l = [...out].sort();
  memo.set(script, l);
  return l;
}
