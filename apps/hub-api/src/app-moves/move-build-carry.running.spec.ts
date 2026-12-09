import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAEMON_ARCH_SCRIPT, parseDaemonArch, parseRunningFacts, runningFactsScript, tagRunningImageScript } from "./move-build-carry";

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

describe("what the app runs, asked at move time (M3): facts only, nothing changed", () => {
  const ID = `sha256:${"a".repeat(64)}`;
  const run = (body: string, script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-run-facts-"));
    try {
      const log = join(dir, "log");
      writeFileSync(log, "");
      writeFileSync(join(dir, "docker"), `#!/bin/bash\necho "$*" >> "${log}"\n${body}\n`);
      chmodSync(join(dir, "docker"), 0o755);
      writeFileSync(join(dir, "uname"), "#!/bin/bash\necho aarch64\n");
      chmodSync(join(dir, "uname"), 0o755);
      const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
      return { status: r.status, out: r.stdout, calls: readFileSync(log, "utf8").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const running = `case "$1" in ps) echo c1;; inspect) echo ${ID};; image) echo "arm64 123456";; esac; exit 0`;

  it("reports the running image's id, architecture and size, and tags nothing", () => {
    const r = run(running, runningFactsScript({ id: "app1" }));
    expect(r.status).toBe(0);
    expect(parseRunningFacts(r.out)).toEqual({ state: "present", id: ID, arch: "arm64", sizeBytes: 123456 });
    expect(r.calls.some((c) => c.startsWith("tag "))).toBe(false);
  });

  it("nothing running, or an image that cannot be read, says so", () => {
    expect(parseRunningFacts(run(`case "$1" in ps) true;; esac; exit 0`, runningFactsScript({ id: "app1" })).out)).toEqual({ state: "none" });
    expect(parseRunningFacts(run(`case "$1" in ps) echo c1;; inspect) echo ${ID};; image) exit 1;; esac; exit 0`, runningFactsScript({ id: "app1" })).out)).toEqual({ state: "unknown" });
    expect(parseRunningFacts("")).toBeNull();
  });

  it("the daemon's architecture, else the kernel's", () => {
    expect(parseDaemonArch(run(`[ "$1" = version ] && echo amd64; exit 0`, DAEMON_ARCH_SCRIPT).out)).toBe("amd64");
    expect(parseDaemonArch(run(`exit 1`, DAEMON_ARCH_SCRIPT).out)).toBe("aarch64");
  });
});
