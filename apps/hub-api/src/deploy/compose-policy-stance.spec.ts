import { decideViolations, formatBlocking, STRICT_STANCE, type ComposePolicyStance, type Violation } from "./compose-policy-rules";
import { evaluateComposePolicy } from "./compose-safety";
import { buildComposeUpScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

const crit = (rule: string): Violation => ({ rule, severity: "critical", field: "f", message: `m-${rule}`, fix: `fix-${rule}` });
const warn = (rule: string): Violation => ({ rule, severity: "warning", field: "f", message: `m-${rule}`, fix: `fix-${rule}` });
const NOW = "2027-01-10T00:00:00.000Z";
const legacy = (over: Partial<ComposePolicyStance> = {}): ComposePolicyStance => ({ legacy: true, excusedRules: [], graceEndsAt: "2027-02-01T00:00:00.000Z", now: NOW, ...over });

describe("decideViolations: new apps are strict, existing apps get a recorded exception and a recorded grace date, nothing is indefinite", () => {
  it("a NEW app: every violation blocks, an exception or a grace date changes nothing", () => {
    const stance: ComposePolicyStance = { legacy: false, excusedRules: ["docker-socket"], graceEndsAt: "2099-01-01T00:00:00.000Z", now: NOW };
    const d = decideViolations([crit("docker-socket"), warn("unknown-key")], stance);
    expect(d.blocking.map((v) => v.rule)).toEqual(["docker-socket", "unknown-key"]);
    expect(d.allowed).toEqual([]);
    expect(decideViolations([crit("x")], STRICT_STANCE).blocking).toHaveLength(1);
  });

  it("an EXISTING app: a critical rule blocks unless an active exception names that very rule", () => {
    expect(decideViolations([crit("docker-socket")], legacy()).blocking).toHaveLength(1);
    expect(decideViolations([crit("docker-socket")], legacy({ excusedRules: ["privileged"] })).blocking).toHaveLength(1); // another rule's exception
    const d = decideViolations([crit("docker-socket"), crit("privileged")], legacy({ excusedRules: ["docker-socket"] }));
    expect(d.blocking.map((v) => v.rule)).toEqual(["privileged"]);
    expect(d.allowed).toEqual([{ violation: expect.objectContaining({ rule: "docker-socket" }), because: "exception" }]);
  });

  it("an EXISTING app: warnings pass until the recorded grace date, then block exactly like the rest", () => {
    expect(decideViolations([warn("unknown-key")], legacy()).allowed[0].because).toBe("grace");
    expect(decideViolations([warn("unknown-key")], legacy({ graceEndsAt: "2027-01-10T00:00:00.000Z" })).blocking).toHaveLength(1); // the end date itself is the end
    expect(decideViolations([warn("unknown-key")], legacy({ graceEndsAt: "2026-12-31T00:00:00.000Z" })).blocking).toHaveLength(1);
    expect(decideViolations([warn("unknown-key")], legacy({ graceEndsAt: null })).blocking).toHaveLength(1); // no recorded date = no grace
    // a critical rule is never softened by the grace window
    expect(decideViolations([crit("privileged")], legacy()).blocking).toHaveLength(1);
  });

  it("the preflight text names each blocking rule, its field, what is wrong and how to fix it, and says what stays untouched", () => {
    const text = formatBlocking([crit("docker-socket"), warn("unknown-key")], legacy());
    expect(text).toContain("compose policy blocks this deploy (2 rules)");
    expect(text).toContain("[critical] docker-socket (f): m-docker-socket. Fix: fix-docker-socket");
    expect(text).toContain("[warning] unknown-key (f): m-unknown-key. Fix: fix-unknown-key");
    expect(text).toContain("running version, if any, is untouched");
    expect(text).toContain("up to 30 days");
    expect(formatBlocking([crit("a")], { ...legacy(), legacy: false })).toContain("no exception for it");
    // an exception that does not reach the blocking rule is named, so it is clear why it did not help
    expect(text).not.toContain("exceptions running");
    expect(formatBlocking([crit("host-bind")], legacy({ excusedRules: ["host-device"] }))).toContain("The exceptions running for this app cover host-device, and only those rules.");
    // it never promises more than the checks do
    expect(text).not.toMatch(/isolated like a VM|virtual machine|fully isolated/i);
  });
});

describe("the deploy script builder applies the app's stance", () => {
  const bad = "services:\n  web:\n    image: nginx\n    cap_add: [SYS_ADMIN]\n    some_future_key: 1\n";
  const app = (stance?: ComposePolicyStance): AppSpec => ({ id: "abc", source: "COMPOSE", composeFile: bad, env: {}, hostPort: null, containerPort: null, composePolicy: stance });

  it("no stance (the default) is the strict new-app stance: both violations are listed", () => {
    let m = "";
    try {
      buildComposeUpScript(app());
    } catch (e) {
      m = (e as Error).message;
    }
    expect(m).toContain("dangerous-cap");
    expect(m).toContain("unknown-key");
    expect(m).toContain("nothing was changed");
  });

  it("an existing app within its grace window and with an exception for the critical rule deploys", () => {
    expect(() => buildComposeUpScript(app(legacy({ excusedRules: ["dangerous-cap"] })))).not.toThrow();
  });

  it("without the exception it is blocked even inside the grace window, naming the critical rule only", () => {
    let m = "";
    try {
      buildComposeUpScript(app(legacy()));
    } catch (e) {
      m = (e as Error).message;
    }
    expect(m).toContain("dangerous-cap");
    expect(m).not.toContain("unknown-key"); // the warning is within grace: not a blocker
  });

  it("after the grace date the warning blocks too, exception or not", () => {
    expect(() => buildComposeUpScript(app(legacy({ excusedRules: ["dangerous-cap"], graceEndsAt: "2027-01-01T00:00:00.000Z" })))).toThrow(/unknown-key/);
  });

  it("evaluateComposePolicy names every one of them (what the analysis returns)", () => {
    expect(evaluateComposePolicy(bad, { dataRoot: "/etc/tugra/compose/abc", project: "tugra_abc" }).map((v) => v.rule).sort()).toEqual(["dangerous-cap", "unknown-key"]);
  });
});
