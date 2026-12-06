import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tagRunningImageScript } from "./move-build-carry";

// 6 Dec 2026: servet-crm's pinned commit was gone from the rewritten branch, so the move's rebuild failed although the app ran fine.
describe("a move carries the image the app runs instead of rebuilding it", () => {
  const run = (running: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-run-img-"));
    try {
      const log = join(dir, "log");
      writeFileSync(log, "");
      writeFileSync(
        join(dir, "docker"),
        `#!/bin/bash\necho "$*" >> "${log}"\ncase "$1" in ps) ${running ? "echo c1" : "true"};; inspect) echo sha256:${"a".repeat(64)};; esac\nexit 0\n`,
      );
      chmodSync(join(dir, "docker"), 0o755);
      const r = spawnSync("bash", ["-c", tagRunningImageScript({ id: "app1" }, "mvabc")], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
      return { status: r.status, out: r.stdout, calls: readFileSync(log, "utf8").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("names the running container's exact image as the move's image", () => {
    const r = run(true);
    expect(r.status).toBe(0);
    expect(r.calls[0]).toBe("ps --filter name=^/tugra_app1$ -q");
    expect(r.calls).toContain(`tag sha256:${"a".repeat(64)} tugra_app1:mvabc`);
    expect(r.out).toContain("TUGRA_RUNNING_TAGGED sha256:");
  });

  it("says so when nothing of the app runs (the move then builds)", () => {
    const r = run(false);
    expect(r.status).toBe(3);
    expect(r.out).toContain("TUGRA_NO_RUNNING");
    expect(r.calls.some((c) => c.startsWith("tag "))).toBe(false);
  });
});
