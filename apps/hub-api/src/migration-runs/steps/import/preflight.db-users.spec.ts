import { Logger } from "@nestjs/common";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTOR, RunWorld, defaultPlan } from "../../core/testing/run-world";
import { CONSUMER_DONE, outsideConsumersScript, parseOutsideConsumers, type OutsideConsumer } from "./baseline/outside-consumers";

jest.setTimeout(30_000);
beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "error").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

/** Run the script against a fake docker: `containers` maps a name to its labels-managed flag and its variable text. */
function runScript(script: string, containers: Record<string, { managed?: boolean; env: string }>): string {
  const dir = mkdtempSync(join(tmpdir(), "tugra-dbusers-"));
  try {
    const data = join(dir, "data.json");
    writeFileSync(data, JSON.stringify(containers));
    const docker = join(dir, "docker");
    writeFileSync(
      docker,
      [
        "#!/usr/bin/env node",
        `const c = require(${JSON.stringify(data)});`,
        "const a = process.argv.slice(2);",
        "if (a[0] === 'ps') { process.stdout.write(Object.keys(c).join('\\n') + '\\n'); process.exit(0); }",
        "if (a[0] === 'inspect') { const n = a[a.length - 1]; const f = a[2]; if (!c[n]) process.exit(1);",
        "  if (f.includes('tugra.managed')) { process.stdout.write(c[n].managed ? 'true\\n' : '\\n'); process.exit(0); }",
        "  process.stdout.write(c[n].env + '\\n'); process.exit(0); }",
        "process.exit(1);",
      ].join("\n"),
    );
    chmodSync(docker, 0o755);
    return execFileSync("bash", ["-c", script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).toString();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("who else on the box uses a moved database by its Coolify name", () => {
  const db = "db0uuid0pg";
  const containers = {
    "app0uuid0web-123456": { env: `DATABASE_URL=postgres://u:SECRETVALUE@${db}:5432/app` }, // the move's own app
    "billing-worker": { env: `DATABASE_URL=postgres://u:SECRETVALUE@${db}:5432/app\nOTHER=1` }, // left out of the move
    "unrelated": { env: "DATABASE_URL=postgres://u:p@elsewhere:5432/x" },
    "tugra-web": { managed: true, env: `DATABASE_URL=postgres://u:p@${db}:5432/app` }, // Tugra's own copy
    "coolify": { env: `X=${db}` },
  };

  it("names only containers outside the move, and prints no value", () => {
    const out = runScript(outsideConsumersScript([db], ["app0uuid0web", db]), containers);
    expect(out).not.toContain("SECRETVALUE");
    expect(out).not.toContain("postgres://");
    expect(parseOutsideConsumers(out, [db])).toEqual([{ container: "billing-worker", databases: [db] }]);
  });

  it("a cut or missing answer is unknown, never 'nobody uses it'", () => {
    expect(parseOutsideConsumers("", [db])).toBeNull();
    expect(parseOutsideConsumers(`TUGRA_DBUSER billing-worker ${db}`, [db])).toBeNull();
    expect(parseOutsideConsumers(CONSUMER_DONE, [db])).toEqual([]);
  });

  it("never puts anything but a plain uuid in the script", () => {
    const s = outsideConsumersScript(["db'; rm -rf /", db], ["x$(id)"]);
    expect(s).not.toContain("rm -rf");
    expect(s).not.toContain("$(id)");
  });
});

describe("PREFLIGHT in place: an outside user of a moved database holds the move until the owner decides", () => {
  const plan = () =>
    defaultPlan({
      items: [
        { itemRef: "app:_:app0uuid0web", kind: "app", name: "web", proposed: { source: "GIT", domain: "web.example.com" }, risks: [], dependsOn: [] },
        { itemRef: "database:_:db0uuid0pg", kind: "database", name: "main-db", proposed: { engine: "POSTGRES" }, risks: [], dependsOn: [] },
      ] as never,
    });

  function world(answer: OutsideConsumer[] | null) {
    const w = new RunWorld();
    w.port.plan_ = plan();
    const asked: Array<{ dbUuids: readonly string[]; movedUuids: readonly string[] }> = [];
    (w.port as unknown as { outsideConsumers: unknown }).outsideConsumers = async (_u: string, input: { dbUuids: string[]; movedUuids: string[] }) => {
      asked.push(input);
      return answer;
    };
    return { w, asked };
  }
  const start = async (w: RunWorld) => {
    const v = await w.service.create(ACTOR, w.createBody({ topology: "swap-proxy", mode: "takeover" }), { inPlace: true });
    await w.start(v.id);
    await w.settle(v.id);
    return v.id;
  };
  const checks = async (w: RunWorld, id: string) => (await w.view(id)).steps.find((s) => s.key === "PREFLIGHT")!.gate!.checks.filter((c) => c.id.startsWith("preflight.db-users"));

  it("names the container and the database, asks with the move's own uuids, and does not pass on its own", async () => {
    const { w, asked } = world([{ container: "billing-worker", databases: ["db0uuid0pg"] }]);
    const id = await start(w);
    expect(asked[0]).toEqual({ serverId: expect.any(String), dbUuids: ["db0uuid0pg"], movedUuids: ["app0uuid0web", "db0uuid0pg"] });
    // an ackable problem: the pre-gate shows it as a warning and the approval gate parks the run until the owner accepts or fixes it
    expect(await checks(w, id)).toEqual([expect.objectContaining({ code: "preflight.db-user-outside", params: { container: "billing-worker", databases: "main-db" }, ackable: true })]);
    expect(w.stepStatus(id, "PREFLIGHT")).not.toBe("PASSED");
  });

  it("nobody outside: one passing line", async () => {
    const { w } = world([]);
    const id = await start(w);
    expect(await checks(w, id)).toEqual([expect.objectContaining({ status: "pass", code: "preflight.db-users-none" })]);
  });

  it("a copy is not asked (its source keeps running until the owner stops it)", async () => {
    const { w, asked } = world([{ container: "billing-worker", databases: ["db0uuid0pg"] }]);
    const id = await w.run();
    expect(asked).toEqual([]);
    expect(await checks(w, id)).toEqual([]);
  });
});
