import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx") && !f.includes(".test."));
/** Where a raw element is the point: the parts themselves, and the page that shows when the app (and its styles) could not load. */
const RAW_BUTTON_OK = [/^components\/(reui|shadcn)\//, /^app\/global-error\.tsx$/];
const code = (f: string) => readFileSync(join(SRC, f), "utf8").replace(/^\s*\{?\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

describe("shared parts", () => {
  it("buttons come from the shared parts, not from hand-written <button> elements", () => {
    const raw = files.filter((f) => !RAW_BUTTON_OK.some((ok) => ok.test(f)) && /<button[\s>]/.test(code(f)));
    expect(raw).toEqual([]);
  });

  it("check boxes, radio buttons and selects come from native-controls", () => {
    const own = /^components\/(reui|shadcn)\/|^components\/native-controls\.tsx$/;
    expect(files.filter((f) => !own.test(f) && /<select[\s>]|<input\b(?:=>|[^>])*?type="(checkbox|radio)"/.test(code(f)))).toEqual([]);
  });

  it("headings and labels are written in normal case", () => {
    expect(files.filter((f) => !/^components\/(reui|shadcn)\//.test(f) && /textTransform: "uppercase"|[\s"]uppercase[\s"]/.test(code(f)))).toEqual([]);
  });

  it("every colour a page names is in the theme", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    const known = new Set([...css.matchAll(/^\s*(--(?:c|fs|r)-?[\w-]*):/gm)].map((m) => m[1]));
    const missing = files.flatMap((f) => [...code(f).matchAll(/var\((--c-[\w-]+)\)/g)].filter((m) => !known.has(m[1])).map((m) => `${f} ${m[1]}`));
    expect(missing).toEqual([]);
  });

  it("a link that looks like a button is one element (LinkBtn), not a button inside a link", () => {
    expect(files.filter((f) => /<Link\b(?:=>|[^>])*>\s*<(Btn|Button|IconBtn)\b/.test(code(f)))).toEqual([]);
  });
});
