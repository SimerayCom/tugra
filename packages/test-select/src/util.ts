import { createHash } from "node:crypto";

export const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex").slice(0, 32);

const globs = new Map<string, RegExp>();
/** Small glob: `**` any depth, `*` inside one segment, `?` one character, `{a,b}` choice. Paths use "/". */
export function toRegExp(glob: string): RegExp {
  let re = globs.get(glob);
  if (re) return re;
  let out = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{") {
      depth++;
      out += "(?:";
    } else if (c === "}" && depth) {
      depth--;
      out += ")";
    } else if (c === "," && depth) out += "|";
    else out += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  re = new RegExp(`^${out}$`);
  globs.set(glob, re);
  return re;
}
const lists = new WeakMap<readonly string[], { names: Set<string>; globs: RegExp[] }>();
/** A list can name thousands of files one by one, so plain names are looked up and only real patterns are tried. */
export function matches(path: string, list: readonly string[]): boolean {
  let l = lists.get(list);
  if (!l) lists.set(list, (l = { names: new Set(list), globs: list.filter((g) => /[*?{]/.test(g)).map(toRegExp) }));
  return l.names.has(path) || l.globs.some((g) => g.test(path));
}
