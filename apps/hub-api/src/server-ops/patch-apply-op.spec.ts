import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PATCH_APPLY_TOKENS, patchApplyArgs, patchApplyOpFits, patchApplyScript, patchApplyTemplates, type PatchApplySpec } from "./patch-apply-op";
import { buildInstallPhasedScript, buildPatchRunScript, buildUpgradeOneScript, wrapHostExec } from "./patch-script";

const ROOT = join(__dirname, "..", "..", "..", "..");
const read = (p: string): unknown => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

describe("patch.apply: the agent's templates and golden cases", () => {
  it("the templates the agent embeds are exactly what the hub's builders make now (regenerate them when a builder changes)", () => {
    expect(read("agent/internal/opcatalog/scripts/patch-apply.json")).toEqual(patchApplyTemplates());
  });

  it("every golden case the agent is tested against is the hub's own script for those arguments", () => {
    const gold = read("packages/shared/fixtures/op-patch-apply.json") as { op: string; cases: Array<{ args: Record<string, string>; script: string }> };
    expect(gold.op).toBe("patch.apply");
    expect(new Set(gold.cases.map((c) => c.args.kind))).toEqual(new Set(["all", "except-engine", "one", "phased"]));
    for (const c of gold.cases) {
      const spec = { kind: c.args.kind, ...(c.args.pkg !== undefined ? { pkg: c.args.pkg } : {}) } as PatchApplySpec;
      const run = { id: c.args.id, unitSec: Number(c.args.unitSec), lines: Number(c.args.lines), remainSec: Number(c.args.remainSec), killSec: Number(c.args.killSec) };
      expect(c.script).toBe(patchApplyScript(spec, run));
      expect(patchApplyArgs(spec, run)).toEqual(c.args);
    }
  });

  it("the script is the one the service sent before: the same builders, a phased package guarded as one package", () => {
    const run = { id: "0123456789abcdef", unitSec: 900, lines: 5, remainSec: 950, killSec: 10 };
    expect(patchApplyScript({ kind: "one", pkg: "openssl" }, run)).toBe(
      wrapHostExec(buildPatchRunScript(buildUpgradeOneScript("openssl"), { id: run.id, deadlineSec: 900, lines: 5, guard: { kind: "one", pkg: "openssl" } }), { deadlineSec: 950, killSec: 10 }),
    );
    expect(patchApplyScript({ kind: "phased", pkg: "g++" }, run)).toBe(
      wrapHostExec(buildPatchRunScript(buildInstallPhasedScript("g++"), { id: run.id, deadlineSec: 900, lines: 5, guard: { kind: "one", pkg: "g++" } }), { deadlineSec: 950, killSec: 10 }),
    );
  });

  it("no placeholder can be a real value, and every template keeps its placeholders", () => {
    const t = patchApplyTemplates();
    for (const v of Object.values(PATCH_APPLY_TOKENS)) expect(v).toMatch(/^@@[A-Z_0-9]+@@$/);
    expect(t.inner.one).toContain(PATCH_APPLY_TOKENS.pkg);
    expect(t.run.one).toContain(PATCH_APPLY_TOKENS.pkg);
    expect(t.run.all).not.toContain(PATCH_APPLY_TOKENS.pkg);
    expect(t.wrap).toContain(PATCH_APPLY_TOKENS.payloadB64);
  });

  it("only a run within the agent's ranges goes as the operation", () => {
    const ok = { id: "deadbeef", unitSec: 1800, lines: 0, remainSec: 1950, killSec: 10 };
    expect(patchApplyOpFits(ok)).toBe(true);
    expect(patchApplyOpFits({ ...ok, unitSec: 86401 })).toBe(false);
    expect(patchApplyOpFits({ ...ok, remainSec: 0 })).toBe(false);
    expect(patchApplyOpFits({ ...ok, lines: 1.5 })).toBe(false);
    expect(patchApplyOpFits({ ...ok, id: "DEADBEEF" })).toBe(false);
  });
});

describe("patch.apply / patch.check: the versions an agent advertises", () => {
  it("are the short SHA-256 of the exact bytes the agent embeds (the same the Go side computes)", () => {
    const { createHash } = jest.requireActual("node:crypto") as typeof import("node:crypto");
    const fileBytes = readFileSync(join(ROOT, "agent/internal/opcatalog/scripts/patch-apply.json"), "utf8");
    const { patchApplyVersion, shortSha } = jest.requireActual("./patch-apply-op") as typeof import("./patch-apply-op");
    expect(patchApplyVersion()).toBe(createHash("sha256").update(fileBytes).digest("hex").slice(0, 12));
    const check = readFileSync(join(ROOT, "agent/internal/opcatalog/scripts/patch-check.sh"), "utf8");
    expect(shortSha(check)).toMatch(/^[0-9a-f]{12}$/);
  });
});
