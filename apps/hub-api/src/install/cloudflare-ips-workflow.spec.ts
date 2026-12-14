import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "cloudflare-ips.yml");

describe(".github/workflows/cloudflare-ips.yml", () => {
  const raw = readFileSync(WORKFLOW, "utf8");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = parseYaml(raw) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const steps = Object.values(doc.jobs ?? {}).flatMap((j: any) => (j.steps ?? []) as Array<{ uses?: string; with?: Record<string, unknown>; run?: string }>);

  it("runs only on its schedule or by hand, with read-only contents and no secret", () => {
    expect(Object.keys(doc.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(raw).not.toMatch(/secrets\./);
  });

  it("never leaves the token in the checkout (persist-credentials: false on every checkout)", () => {
    const checkouts = steps.filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const c of checkouts) expect(c.with?.["persist-credentials"]).toBe(false);
  });

  it("only checks the list, never rewrites it", () => {
    const runs = steps.map((s) => s.run ?? "").filter(Boolean);
    expect(runs).toEqual(["node scripts/refresh-cloudflare-ips.mjs --check"]);
  });
});
