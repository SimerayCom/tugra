import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** deploy/hub-start.sh with stand-ins for `node` and `prisma` that write down how they were called. */
const REPO = join(__dirname, "..", "..", "..", "..");
const SCRIPT = join(REPO, "deploy", "hub-start.sh");

describe("how the hub's container starts", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "hub-start-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
  function start(stubs: { prisma?: string; settle?: string }) {
    const put = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${dir}/calls"\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    put("prisma", stubs.prisma ?? "exit 0");
    put("node", `case "$2" in --now) exit 0 ;; esac\ncase "$1" in *settle-migration.js) ${stubs.settle ?? "exit 0"} ;; esac\nexit 7`);
    const p = spawn("sh", [SCRIPT], { cwd: dir, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` } });
    return { p, exit: new Promise<number | null>((r) => p.on("close", (code) => r(code))) };
  }
  const reached = async (line: string) => {
    for (let i = 0; i < 100 && !calls().includes(line); i++) await new Promise((r) => setTimeout(r, 50));
    expect(calls()).toContain(line);
  };
  const SETTLE = "node dist/prisma/settle-migration.js";

  it("a cut-off migration is settled first, then the migrations run, then it becomes the hub", async () => {
    expect(await start({}).exit).toBe(7);
    expect(calls()).toEqual([SETTLE, "prisma migrate deploy", "node dist/main.js"]);
  });
  it("settling says nothing about the start: `migrate deploy` decides", async () => {
    expect(await start({ settle: "exit 1" }).exit).toBe(7);
  });
  it("a failed migration is settled before the container ends, so that the previous release can start", async () => {
    expect(await start({ prisma: "exit 3" }).exit).toBe(3);
    expect(calls()).toEqual([SETTLE, "prisma migrate deploy", SETTLE]); // without --now: it may have failed because another hub is at them
  });
  it("a failed migration that cannot be settled either ends with the migration's own code", async () => {
    expect(await start({ prisma: "exit 3", settle: "exit 1" }).exit).toBe(3);
    expect(calls()).toEqual([SETTLE, "prisma migrate deploy", SETTLE]);
  });
  it("told to stop during a migration: it stops it, settles it, and the hub does not start", async () => {
    const s = start({ prisma: "exec sleep 30" });
    await reached("prisma migrate deploy");
    s.p.kill("SIGTERM");
    expect(await s.exit).toBe(143);
    expect(calls()).toEqual([SETTLE, "prisma migrate deploy", `${SETTLE} --now`]);
  }, 20_000);
  it("told to stop while it settles: no migration is begun", async () => {
    const s = start({ settle: "exec sleep 30" });
    await reached(SETTLE);
    s.p.kill("SIGTERM");
    expect(await s.exit).toBe(143);
    expect(calls()).toEqual([SETTLE, `${SETTLE} --now`]);
  }, 20_000);

  it("the image runs this script, from the hub's directory", () => {
    const image = readFileSync(join(REPO, "deploy", "Dockerfile.hub"), "utf8");
    expect(image).toContain("COPY deploy/hub-start.sh ./start.sh");
    expect(image).toMatch(/^CMD \["sh", "start\.sh"\]$/m);
    expect(existsSync(join(REPO, "apps/hub-api/src/prisma/settle-migration.ts"))).toBe(true);
  });
});
