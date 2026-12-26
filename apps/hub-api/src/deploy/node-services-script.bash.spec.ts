import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNodeServicesScript, parseNodeServices } from "./node-services-script";

// REAL bash + a fake docker: a list that lacks a service must never read as the whole list.
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-nodesvc-"));
  writeFileSync(
    join(tmp, "docker"),
    [
      "#!/bin/bash",
      `echo "$@" >> "${tmp}/calls"`,
      `case "$1 $2" in`,
      `  "node ps") printf '%s' "$FAKE_TASKS"; exit "\${FAKE_PS_EXIT:-0}";;`,
      `  "inspect --type") printf '%b' "$FAKE_TASK_SERVICES"; exit "\${FAKE_TASK_EXIT:-0}";;`,
      `  "service inspect") printf '%b' "$FAKE_LINES"; exit "\${FAKE_SVC_EXIT:-0}";;`,
      `esac`,
    ].join("\n"),
  );
  chmodSync(join(tmp, "docker"), 0o755);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const run = (env: Record<string, string> = {}) => spawnSync("/bin/bash", ["-c", buildNodeServicesScript("n1")], { env: { PATH: `${tmp}:/usr/bin:/bin`, HOME: tmp, ...env }, encoding: "utf8" });
const calls = () => (existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8") : "");

describe("what runs on a node", () => {
  it("an empty node is an empty list, and asks nothing more", () => {
    const r = run();
    expect([r.status, parseNodeServices(r.stdout)]).toEqual([0, []]);
    expect(calls().trim().split("\n")).toHaveLength(1);
  });

  it("counts the tasks of a service and asks about it once", () => {
    const r = run({ FAKE_TASKS: "t1\nt2\nt3", FAKE_TASK_SERVICES: "s1\\ns1\\ns2\\n", FAKE_LINES: 'TUGRA_NODE_SVC s1 replicated m= c=null n="web"\\nTUGRA_NODE_SVC s2 global m=bind@ro, c= n="agent"\\n' });
    expect(r.status).toBe(0);
    expect(parseNodeServices(r.stdout)).toEqual([
      { id: "s1", name: "web", global: false, tasks: 2, localData: false, constraints: [] },
      { id: "s2", name: "agent", global: true, tasks: 1, localData: false, constraints: [] },
    ]);
    expect(calls()).toMatch(/service inspect .* s1 s2\n/s);
  });

  it.each([{ FAKE_PS_EXIT: "1" }, { FAKE_TASKS: "t1", FAKE_TASK_EXIT: "1" }, { FAKE_TASKS: "t1", FAKE_TASK_SERVICES: "s1\\n", FAKE_SVC_EXIT: "1" }])("fails when Docker does not answer in full (%j)", (env) => {
    expect(run(env as unknown as Record<string, string>).status).not.toBe(0);
  });

  it("the template asks for no environment, secret or volume option value", () => {
    const s = buildNodeServicesScript("n1");
    expect(s).not.toMatch(/\.Env|\.Secrets|\.Configs|json \.Spec\}|json \.\}|json \.Options|\.Source/);
  });
});

describe("reading the answer", () => {
  const one = (m: string, c = "null") => parseNodeServices(`TUGRA_NODE_TASK s1\nTUGRA_NODE_SVC s1 replicated m=${m} c=${c} n="web"\nTUGRA_NODE_DONE`);
  it.each([
    ["volume,", true], ["volume@ro,", true], ["volume@local,", true], ["bind,", true], ["tmpfs,volume,", true],
    ["", false], ["bind@ro,", false], ["tmpfs,", false], ["cluster,", false], ["volume@nfs-driver,", false], ["volume@local@options,", false],
  ])("mounts %s → data on this disk: %s", (m, local) => expect(one(m)?.[0].localData).toBe(local));

  it("reads placement rules as they are, escaped signs included", () => {
    expect(one("", '["node.id==n1","node.labels.a != b \\u003c c"]')?.[0].constraints).toEqual(["node.id==n1", "node.labels.a != b < c"]);
  });

  it("an answer that is cut, or lacks a service that has a task, is no answer", () => {
    expect(parseNodeServices("TUGRA_NODE_TASK s1")).toBeNull();
    expect(parseNodeServices("TUGRA_NODE_TASK s1\nTUGRA_NODE_DONE")).toBeNull();
    expect(parseNodeServices("TUGRA_NODE_TASK s1\nTUGRA_NODE_SVC s1 replicated m= c=[broken] n=\"web\"\nTUGRA_NODE_DONE")).toBeNull();
  });
});
