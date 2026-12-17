import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));

/** Statements that load `@tugra/shared` itself (a type-only import or export is erased and loads nothing). */
const loadsIndex = (text: string): boolean =>
  /(^|\n)\s*(import|export)\s+(?!type\b)(?:[^;"']*?\sfrom\s+)?["']@tugra\/shared(\/dist(\/index)?)?["']/.test(text) || /(require|import)\(\s*["']@tugra\/shared(\/dist(\/index)?)?["']\s*\)/.test(text);

describe("imports of @tugra/shared", () => {
  it("never load the package index: it pulls in node: modules and the browser bundle does not build (import @tugra/shared/dist/<module>)", () => {
    expect(files(SRC).filter((f) => loadsIndex(readFileSync(f, "utf8"))).map((f) => f.slice(SRC.length + 1))).toEqual([]);
  });

  it.each([
    ['import { A } from "@tugra/shared";', true],
    ['import {\n  A,\n  B,\n} from "@tugra/shared";', true],
    ['export { A } from "@tugra/shared";', true],
    ['const m = await import("@tugra/shared");', true],
    ['import type { A } from "@tugra/shared";', false],
    ['import { A } from "@tugra/shared/dist/origin-lock";', false],
    ['import type { A } from "@tugra/shared";\nimport { b } from "./b";', false],
  ])("judges %j", (text, loads) => {
    expect(loadsIndex(text)).toBe(loads);
  });
});
