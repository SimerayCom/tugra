import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The smallest text in the panel is 12px. Glyph boxes and icons are not text and are not looked at.
const SMALL = [
  /font-size:\s*(?:[0-9]|1[01])(?:\.\d+)?px/, // css, svg style
  /\bfontSize\s*[:=]\s*\{?["']?(?:[0-9]|1[01])(?:\.\d+)?(?:px)?["']?(?=\s*[,;}\s/>])/, // inline styles, svg attribute
  /\bfontSize\s*:[^,}\n]*\?\s*(?:[0-9]|1[01])(?:\.\d+)?\s*:/, // cond ? 11 : 13
  /\bfontSize\s*:[^,}\n]*\?[^:,}\n]*:\s*(?:[0-9]|1[01])(?:\.\d+)?(?=\s*[,}])/, // cond ? 13 : 11
  /\btext-\[(?:[0-9]|1[01])(?:\.\d+)?px\]/, // tailwind
  /--fs-[a-z]+:\s*(?:[0-9]|1[01])(?:\.\d+)?px/, // tokens
];

const src = join(__dirname, "..");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("text size", () => {
  it("catches the ways a size is written", () => {
    for (const s of ["font-size: 11px;", "style={{ fontSize: 10.5, x }}", '<text fontSize="9" />', "fontSize: a ? 11 : 13 }", "fontSize: a ? 13 : 11 }", "text-[11px]", "--fs-xs: 11px;"]) {
      expect(SMALL.some((re) => re.test(s)), s).toBe(true);
    }
    for (const s of ["font-size: 12px;", "fontSize: 13 }", "fontSize: 112 }", "fontSize: a ? 12 : 13 }", "text-[13px]"]) {
      expect(SMALL.some((re) => re.test(s)), s).toBe(false);
    }
  });

  it("nothing in the panel is smaller than 12px", () => {
    const small = files(src).flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, i) => (SMALL.some((re) => re.test(line)) ? [`${path.slice(src.length + 1)}:${i + 1} ${line.trim().slice(0, 120)}`] : [])),
    );
    expect(small).toEqual([]);
  });
});
