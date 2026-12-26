import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** JSON.parse keeps the last of two equal keys without a word, so one of the two sentences is never shown. */
function duplicateKeys(text: string): string[] {
  const out: string[] = [];
  const open: Array<{ keys: Set<string>; path: string } | null> = [];
  let key = "";
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?|[{}[\]]/g)) {
    if (m[0] === "{") open.push({ keys: new Set(), path: key });
    else if (m[0] === "[") open.push(null);
    else if (m[0] === "}" || m[0] === "]") open.pop();
    else if (m[2]) {
      const top = open[open.length - 1]!;
      key = top.path ? `${top.path}.${m[1]}` : m[1];
      if (top.keys.has(m[1])) out.push(key);
      top.keys.add(m[1]);
    }
  }
  return out;
}

describe("locale files", () => {
  it("finds a key written twice in one object, not the same name in two", () => {
    expect(duplicateKeys('{"a":{"x":"{y}: \\"b\\": 1","x":2},"b":{"x":1},"l":[{"x":1},{"x":2}]}')).toEqual(["a.x"]);
  });

  const root = join(__dirname, "locales");
  const files = readdirSync(root).flatMap((lang) => readdirSync(join(root, lang)).filter((f) => f.endsWith(".json")).map((f) => join(lang, f)));
  it.each(files)("%s has no key twice", (f) => {
    expect(duplicateKeys(readFileSync(join(root, f), "utf8"))).toEqual([]);
  });
});
