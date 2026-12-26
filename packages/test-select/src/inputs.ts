import { lstatSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { sourceOf, type Config } from "./config";
import { around } from "./recorder";
import type { Tree } from "./tree";

const isModules = (p: string): boolean => /(^|\/)node_modules(\/|$)/.test(p);
const stem = (p: string): string => p.replace(/\.[^./]+$/, "");

/** Turns what a test used into inputs that can be compared later without running anything. `since`: when the tests started. `links` remembers where installed packages lead. */
export function toInputs(use: Iterable<string>, tree: Tree, config: Pick<Config, "derived">, root: string, since: number, links = new Map<string, string | null>()): { inputs: string[]; opaque: string | null } {
  const keys = new Set<string>();
  let opaque: string | null = null;
  // a file Git ignores is compared on disk, unless it was made or changed while the tests ran: then nobody knows what the test saw
  const unlisted = (p: string): void => {
    const st = lstatSync(join(root, p), { throwIfNoEntry: false });
    if (!st) return;
    if (Math.max(st.ctimeMs, st.mtimeMs) >= since) opaque ??= `${p} was written during the run`;
    if (/(^|\/)\.env[^/]*$/.test(p)) return;
    // something built, by a rule nobody told us: it is out of date as soon as anything in its package changes, built again or not
    let d = around(p);
    while (d && !tree.has(`${d}/package.json`)) d = around(d);
    keys.add(`s:${d || (tree.has("package.json") ? "" : p.split("/")[0])}`);
  };
  // a file with the same name and another ending, or a folder's index file, could be found in place of this one
  const shadows = (p: string): void => {
    keys.add(`b:${stem(p)}`);
    if (/(^|\/)index\.[^./]+$/.test(p) && p.includes("/")) keys.add(`b:${around(p)}`);
  };
  const projectPath = (at: string): string | null => {
    try {
      const to = relative(root, realpathSync(at));
      return to.startsWith("..") || isModules(to) ? null : to;
    } catch {
      return null;
    }
  };
  const folder = (p: string): void => {
    keys.add(tree.isDir(p) ? `s:${p}` : `f:${p}`);
    if (!tree.isDir(p) && !tree.has(p)) {
      unlisted(p);
      if (statSync(join(root, p), { throwIfNoEntry: false })?.isDirectory()) opaque ??= `the folder ${p} is not part of the project`;
    }
  };
  for (const u of use) {
    const kind = u[0];
    let p = u.slice(1);
    const from = sourceOf(config, p);
    if (from !== null) {
      keys.add(tree.isDir(from) ? `s:${from}` : `f:${from}`);
      continue;
    }
    if (isModules(p)) {
      // a workspace package is reached through a link; an installed one is covered by the lock file
      let to = links.get(p);
      if (to === undefined) links.set(p, (to = projectPath(join(root, p))));
      if (to === null) continue;
      p = to;
      const made = sourceOf(config, p);
      if (made !== null) {
        keys.add(tree.isDir(made) ? `s:${made}` : `f:${made}`);
        continue;
      }
    }
    switch (kind) {
      case "m":
        if (!tree.has(p)) unlisted(p);
        keys.add(`m:${p}`);
        shadows(p);
        break;
      case "v":
        keys.add(`e:${p}`);
        shadows(p);
        break;
      case "x":
        keys.add(`b:${p}`).add(`b:${p}/index`);
        break;
      case "r":
        if (tree.isDir(p)) keys.add(`d:${p}`);
        else {
          if (!tree.has(p)) unlisted(p);
          keys.add(`f:${p}`);
        }
        break;
      case "e":
        if (!tree.has(p) && !tree.isDir(p)) unlisted(p);
        // its size and times may matter, so an existing file counts with its content
        keys.add(tree.has(p) ? `f:${p}` : `e:${p}`);
        break;
      case "l":
        if (!tree.isDir(p)) unlisted(p);
        keys.add(`d:${p}`);
        break;
      case "t":
        folder(p);
        break;
      case "c": {
        const beside = around(p);
        if (tree.has(p) && beside) folder(beside);
        else folder(p);
        break;
      }
    }
  }
  return { inputs: [...keys].sort(), opaque };
}
