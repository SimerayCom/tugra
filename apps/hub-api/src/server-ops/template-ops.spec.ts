import { readFileSync } from "node:fs";
import { join } from "node:path";
import { effectivePollSec } from "../clusters/swarm-deploy.service";
import { buildServiceLogsScript, buildServiceScaleScript } from "../deploy/service-script";
import type { OpGateway } from "./fixed-ops";
import { opVersionFeature } from "./patch-apply-op";
import { TEMPLATE_OPS, fillTemplate, opTemplates, pollsOf, sendTemplated, templateVersion, type TemplateOp } from "./template-ops";
import { buildVolumeRemoveScript } from "./volume-script";

const ROOT = join(__dirname, "..", "..", "..", "..");
const SVC = "tugra_cmx8tf4qm000jnr1acbubj2g2";
const templates = opTemplates();
const gold = JSON.parse(readFileSync(join(ROOT, "packages", "shared", "fixtures", "op-templates.json"), "utf8")) as { cases: { op: TemplateOp; args: Record<string, string>; script: string; version: string }[] };

function gateway(features: string[]) {
  const sendOp = jest.fn().mockResolvedValue({ exitCode: 0, output: "op" });
  const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "cmd" });
  const ws = { supportsOp: (_s: string, op: string) => features.includes(`op:${op}`), agentSupports: (_s: string, f: string) => features.includes(f), sendOp, sendCommand } as unknown as OpGateway;
  return { ws, sendOp, sendCommand };
}
const current = (op: TemplateOp) => [`op:${op}`, opVersionFeature(op, templateVersion(templates[op]))];

describe("operations with arguments: the agent fills the hub's own template", () => {
  it("the agent's embedded copy is exactly what the builders make now (regenerate it when a builder changes)", () => {
    expect(JSON.parse(readFileSync(join(ROOT, "agent", "internal", "opcatalog", "scripts", "templates.json"), "utf8"))).toEqual(templates);
  });

  it("the golden cases both suites read are what the builders make, cover every operation, and carry the version the agent computes", () => {
    for (const c of gold.cases) {
      expect({ op: c.op, script: TEMPLATE_OPS[c.op].build(c.args) }).toEqual({ op: c.op, script: c.script });
      expect(fillTemplate(templates[c.op], c.args)).toBe(c.script);
      expect(templateVersion(templates[c.op])).toBe(c.version);
    }
    expect([...new Set(gold.cases.map((c) => c.op))].sort()).toEqual(Object.keys(TEMPLATE_OPS).sort());
  });

  it("no rule lets a value end the word it stands in", () => {
    const bad = ["", "a b", "a'b", 'a"b', "$(id)", "a;b", "a\nb", "-f", "@@name@@", "`id`", "a\\", "../x"];
    for (const [op, t] of Object.entries(templates)) {
      const good = gold.cases.find((c) => c.op === op)!.args;
      for (const key of Object.keys(t.args)) for (const v of bad) expect([op, key, v, fillTemplate(t, { ...good, [key]: v })]).toEqual([op, key, v, null]);
      expect(fillTemplate(t, { ...good, x: "1" })).toBeNull();
      expect(fillTemplate(t, {})).toBeNull();
    }
    for (const n of ["-1", "+1", "01", "1.5", "1e3", " 1", "10001"]) expect([n, fillTemplate(templates["service.scale"], { name: SVC, replicas: n, polls: "10" })]).toEqual([n, null]);
  });

  it("only an app's own service can be named", () => {
    for (const name of ["tugra-swarm-proxy", "postgres", "tugra_", "tugra_A1", "tugra_a-b"]) expect([name, fillTemplate(templates["service.remove"], { name })]).toEqual([name, null]);
  });

  it("the poll budget travels as the number of questions the script asks, for every budget a rollout can have", () => {
    for (const replicas of [0, 1, 2, 3, 7, 50]) {
      const pollSec = effectivePollSec(Math.max(1, replicas), replicas % 2 ? "curl localhost" : null);
      const args = { name: SVC, replicas: String(replicas), polls: pollsOf(pollSec) };
      expect(fillTemplate(templates["service.scale"], args)).toBe(buildServiceScaleScript(SVC, replicas, pollSec));
    }
  });
});

describe("sendTemplated", () => {
  const script = buildVolumeRemoveScript("free");

  it("goes by name to an agent that carries this exact template", async () => {
    const g = gateway(current("volume.remove"));
    expect((await sendTemplated(g.ws, "s1", "volume.remove", { name: "free" }, script, 60_000)).output).toBe("op");
    expect(g.sendOp).toHaveBeenCalledWith("s1", "volume.remove", { name: "free" }, "bulk", 60_000);
    expect(g.sendCommand).not.toHaveBeenCalled();
  });

  it("an older agent, or one with another version of the template, gets the signed script as before", async () => {
    for (const features of [[], ["op:volume.remove"], ["op:volume.remove", "opv:volume.remove:000000000000"]]) {
      const g = gateway(features);
      expect((await sendTemplated(g.ws, "s1", "volume.remove", { name: "free" }, script, 60_000)).output).toBe("cmd");
      expect(g.sendCommand).toHaveBeenCalledWith("s1", script, "bulk", 60_000);
      expect(g.sendOp).not.toHaveBeenCalled();
    }
  });

  it("a call the template does not cover goes signed, never as a different script: logs since a time", async () => {
    const g = gateway(current("service.logs"));
    const since = buildServiceLogsScript(SVC, 200, "1h");
    await sendTemplated(g.ws, "s1", "service.logs", { name: SVC, tail: "200" }, since);
    expect(g.sendCommand).toHaveBeenCalledWith("s1", since, "swarm", 20_000);
    await sendTemplated(g.ws, "s1", "service.logs", { name: SVC, tail: "200" }, buildServiceLogsScript(SVC, 200));
    expect(g.sendOp).toHaveBeenCalledWith("s1", "service.logs", { name: SVC, tail: "200" }, "swarm", 20_000);
  });
});
