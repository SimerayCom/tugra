/**
 * Real-bash run of the cancel settle against a stub `docker` that keeps container state in files: whatever line the cancel killed the
 * zero-downtime script at, exactly ONE container of the app is left serving and nothing else of it is touched.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRollingCancelSettleScript, containerName, prevName, rolloutName } from "./deploy-script";

const bashAvailable = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const d = bashAvailable ? describe : describe.skip;
const app = { id: "cmxweb1" };
const C = containerName(app);
const R = rolloutName(app);
const P = prevName(app);

d("cancel of a zero-downtime deploy (real bash + stub docker)", () => {
  let bin: string;
  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), "tugra-rc-bin-"));
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/bin/bash",
        'S="$STATE"',
        'case "$1" in',
        '  inspect) if [ "$2" = -f ]; then n="$4"; [ -f "$S/$n" ] || exit 1; [ "$(cat "$S/$n")" = running ] && echo true || echo false; else [ -f "$S/$2" ]; fi ;;',
        '  rm) n="$3"; rm -f "$S/$n" ;;',
        '  rename) [ -f "$S/$2" ] && [ ! -f "$S/$3" ] && mv "$S/$2" "$S/$3" ;;',
        '  start) [ -f "$S/$2" ] && echo running > "$S/$2" ;;',
        "esac",
      ].join("\n"),
    );
    chmodSync(join(bin, "docker"), 0o755);
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  const run = (state: Record<string, "running" | "stopped">) => {
    const s = mkdtempSync(join(tmpdir(), "tugra-rc-st-"));
    for (const [n, v] of Object.entries(state)) writeFileSync(join(s, n), v);
    const r = spawnSync("bash", ["-c", buildRollingCancelSettleScript(app)], { env: { PATH: `${bin}:${process.env.PATH}`, STATE: s }, encoding: "utf8" });
    const after = Object.fromEntries(readdirSync(s).map((n) => [n, readFileSync(join(s, n), "utf8").trim()]));
    rmSync(s, { recursive: true, force: true });
    return { out: r.stdout, after };
  };
  const serving = (after: Record<string, string>) => Object.values(after).filter((v) => v === "running").length;

  it("the case of 3 Dec: old and new both running and routed → the new copy goes, the old one serves alone", () => {
    const r = run({ [C]: "running", [R]: "running" });
    expect(r.out).toContain("TUGRA_CANCEL_SETTLE: kept_previous");
    expect(r.after).toEqual({ [C]: "running" });
  });

  it("killed mid-cutover (old already removed) → the new copy is finished as the app's container, never nothing", () => {
    const r = run({ [R]: "running" });
    expect(r.out).toContain("TUGRA_CANCEL_SETTLE: kept_new");
    expect(r.after).toEqual({ [C]: "running" });
  });

  it("killed after the old one was stopped but before it moved aside → the new serves, the old is kept stopped as __prev", () => {
    const r = run({ [C]: "stopped", [R]: "running" });
    expect(r.out).toContain("TUGRA_CANCEL_SETTLE: kept_new");
    expect(r.after).toEqual({ [C]: "running", [P]: "stopped" });
    expect(serving(r.after)).toBe(1);
  });

  it("a soak's __prev with nothing running → the previous version is put back and started", () => {
    const r = run({ [P]: "stopped", [R]: "stopped" });
    expect(r.out).toContain("TUGRA_CANCEL_SETTLE: restored_previous");
    expect(r.after).toEqual({ [C]: "running" });
  });

  it("cancelled before the new copy started → nothing to change, the old keeps serving", () => {
    const r = run({ [C]: "running" });
    expect(r.out).toContain("kept_previous");
    expect(r.after).toEqual({ [C]: "running" });
  });
});
