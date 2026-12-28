import fs from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Error tracking can be taken out of the hub and run on its own. That only stays true while it asks the hub through one door (host.ts) and
 * uses nothing of the hub but what any server has: these places, and no service of the hub's apps, servers, deployments or teams.
 */
const SRC = resolve(__dirname, "..");
const PLAIN = ["errors/", "prisma/prisma.service", "openapi/openapi", "api-tokens/api-auth.guard", "api-tokens/require-scopes.decorator", "api-tokens/scopes.guard", "auth/decorators/current-user.decorator", "auth/strategies/jwt.strategy", "common/zod-validation.pipe", "common/bounded-map"];
const ALLOWED: Record<string, readonly string[]> = {
  "errors/core": ["errors/core/"], // nothing but itself and Node
  errors: PLAIN,
  connectors: [...PLAIN, "connectors/", "common/public-ip"],
};

const files = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /(?<!\.spec)\.ts$/.test(e.name) ? [join(dir, e.name)] : [])) : []);
const imports = (file: string): string[] =>
  [...fs.readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\(\s*)["'](\.[^"']*)["']/g)].map((m) => relative(SRC, resolve(file, "..", m[1]!)).replace(/\\/g, "/"));

describe("what error tracking may import", () => {
  it.each(Object.entries(ALLOWED))("%s", (dir, allowed) => {
    const wrong = files(join(SRC, dir)).flatMap((f) => imports(f).filter((i) => !allowed.some((a) => (a.endsWith("/") ? `${i}/`.startsWith(a) : i === a))).map((i) => `${relative(SRC, f)} imports ${i}`));
    expect(wrong).toEqual([]);
  });
  it("sees a forbidden import", () => {
    expect(files(join(SRC, "observe")).flatMap(imports)).toContain("applications/run-secrets");
  });
});
