import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// A bind mount has no Name (and an empty field is left out): docker's template engine then fails the WHOLE `range .Mounts` with
// "map has no entry for key", and a reader sees a container with no mounts at all (a database whose data volume "does not map", an app
// whose host folder is not there). Optional mount fields are read with `index` everywhere.
const ROOT = join(__dirname, "..");
const files = (d: string): string[] =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    if (statSync(p).isDirectory()) return f === "node_modules" ? [] : files(p);
    return p.endsWith(".ts") && !p.endsWith(".spec.ts") ? [p] : [];
  });

describe("docker mount templates", () => {
  it("never read an optional mount field (Name, Type, Driver) as a plain field inside `range .Mounts`", () => {
    const bad: string[] = [];
    for (const f of files(ROOT)) {
      for (const [n, line] of readFileSync(f, "utf8").split("\n").entries()) {
        if (!line.includes("range .Mounts")) continue;
        const inside = line.slice(line.indexOf("range .Mounts"));
        if (/\{\{\s*\.(Name|Type|Driver)\s*\}\}/.test(inside)) bad.push(`${f.slice(ROOT.length + 1)}:${n + 1}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
