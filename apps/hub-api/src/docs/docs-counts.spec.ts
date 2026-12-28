import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_TOOLS } from "../mcp/mcp-tools";
import { PROVIDER_TYPES } from "../notifications/providers";

/** The numbers and lists the docs give are counted here, so a doc cannot fall behind the code without a red test. */
const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const SRC = join(REPO_ROOT, "apps", "hub-api", "src");
const doc = (name: string) => readFileSync(join(REPO_ROOT, "docs", name), "utf8");

/** The groups of the one place in `text` where `re` matches: a sentence that was reworded must not pass unread. */
function only(text: string, re: RegExp): string[] {
  const all = [...text.matchAll(new RegExp(re.source, "g"))];
  expect(all).toHaveLength(1);
  return all[0].slice(1);
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

/** `METHOD /path` of every route in one controller's source that carries @RequireEdition. */
function gatedRoutes(source: string): string[] {
  const out: string[] = [];
  let base = "";
  let route = "";
  for (const line of source.split("\n")) {
    const controller = /^@Controller\((?:"([^"]*)")?\)/.exec(line);
    if (controller) base = controller[1] ?? "";
    const method = /^\s+@(Get|Post|Put|Patch|Delete)\((?:"([^"]*)")?\)/.exec(line);
    if (method) route = `${method[1].toUpperCase()} /${[base, method[2]].filter(Boolean).join("/")}`;
    if (/^\s*@RequireEdition\(/.test(line)) out.push(route);
  }
  return out;
}

function controllers(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return controllers(p);
    return e.name.endsWith(".controller.ts") ? [p] : [];
  });
}

describe("the numbers in the docs match the code", () => {
  it("api.md: the number of endpoints, rounded down to a full hundred", () => {
    const spec = JSON.parse(readFileSync(join(REPO_ROOT, "apps", "hub-api", "openapi.json"), "utf8")) as { paths: Record<string, object> };
    const operations = Object.values(spec.paths).reduce((n, p) => n + Object.keys(p).filter((k) => HTTP_METHODS.includes(k)).length, 0);
    const [said] = only(doc("api.md"), /More than (\d+) endpoints/);
    expect(Number(said)).toBe(Math.floor((operations - 1) / 100) * 100);
  });

  it("api.md: the MCP tools, how many of them only read, and the guided-migration ones", () => {
    const [total, read, change, migration] = only(doc("api.md"), /(\d+) tools total — (\d+) read \+ (\d+) PAT-scoped mutate\/ops tools \((\d+) of them/).map(Number);
    const reads = MCP_TOOLS.filter((t) => t.scope === "read" || t.scope.startsWith("read:")).length;
    expect({ total, read, change, migration }).toEqual({
      total: MCP_TOOLS.length,
      read: reads,
      change: MCP_TOOLS.length - reads,
      migration: MCP_TOOLS.filter((t) => t.name.startsWith("migration_run_")).length,
    });
  });

  it("open-core.md: the notification providers", () => {
    const [said] = only(doc("open-core.md"), /Notifications \((\d+) providers\)/);
    expect(Number(said)).toBe(PROVIDER_TYPES.length);
  });

  it("open-core.md: the table of Pro routes is the list of routes that carry @RequireEdition", () => {
    const inCode = controllers(SRC).flatMap((f) => gatedRoutes(readFileSync(f, "utf8")));
    const inDocs = [...doc("open-core.md").matchAll(/^\| `((?:GET|POST|PUT|PATCH|DELETE) \/[^`]*)` \|/gm)].map((m) => m[1]);
    expect(inDocs.length).toBeGreaterThan(0);
    expect([...inDocs].sort()).toEqual([...inCode].sort());
  });
});
