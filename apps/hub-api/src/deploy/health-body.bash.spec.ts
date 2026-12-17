/**
 * Real-shell run of the health gate's body match (N05) against a stub `docker`: the status probe answers 200, the body probe prints the
 * expected text and then fails the transfer. A body that arrived only in part is not a healthy answer; a complete one is.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHealthGateFragment } from "./deploy-script";

const shAvailable = spawnSync("sh", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const d = shAvailable ? describe : describe.skip;

d("health gate body match (real sh + stub docker)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-hb-"));
    // The status probe carries `-w '%{http_code}'`; the body probe does not. $BODY_EXIT is the body fetch's exit (curl 18 = partial).
    writeFileSync(
      join(dir, "docker"),
      ["#!/bin/sh", 'case "$*" in *http_code*) printf 200; exit 0;; esac', 'printf "%s" "${BODY:-}"', 'exit "${BODY_EXIT:-0}"'].join("\n"),
    );
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const gate = (env: Record<string, string>) => {
    const lines = buildHealthGateFragment("tugra_abc", { kind: "httpExternal", port: 80, path: "/", responseText: "OK healthy" }, { retries: 1, intervalSec: 0, startPeriodSec: 0 });
    const script = ["set +e", ...lines, 'echo "healthy=$healthy"'].join("\n");
    const r = spawnSync("sh", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}`, ...env }, encoding: "utf8" });
    return r.stdout.trim();
  };

  it("N05: the needle in a body whose transfer failed (exit 18) does not pass", () => {
    expect(gate({ BODY: "...OK healthy...", BODY_EXIT: "18" })).toBe("healthy=0");
  });
  it("the needle in a complete body passes; a complete body without it does not", () => {
    expect(gate({ BODY: "status: OK healthy", BODY_EXIT: "0" })).toBe("healthy=1");
    expect(gate({ BODY: "status: degraded", BODY_EXIT: "0" })).toBe("healthy=0");
  });
});
