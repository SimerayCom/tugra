import type { ComposePolicyStance } from "./compose-policy-rules";
import { buildComposeUpScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

// A deploy that went through only because an admin exception excused a critical rule must be able to say WHICH exception it relied
// on (the hub stores it on the deployment row), so start / restart can require that exception to still be running.
const SOCK = "services:\n  web:\n    image: nginx\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n";
const PLAIN = "services:\n  web:\n    image: nginx\n";
type Tracked = ComposePolicyStance & { exceptions: { id: string; rules: string[]; expiresAt: string }[]; usedExceptionIds: Set<string> };
const stance = (over: Partial<Tracked> = {}): Tracked =>
  ({ legacy: true, excusedRules: ["docker-socket", "privileged"], graceEndsAt: "2099-01-01T00:00:00.000Z", now: "2027-01-10T00:00:00.000Z", exceptions: [{ id: "e-sock", rules: ["docker-socket"], expiresAt: "2027-02-01T00:00:00.000Z" }, { id: "e-priv", rules: ["privileged"], expiresAt: "2027-02-01T00:00:00.000Z" }], usedExceptionIds: new Set<string>(), ...over }) as Tracked;
const app = (composeFile: string, composePolicy: ComposePolicyStance): AppSpec => ({ id: "abc", source: "COMPOSE", composeFile, env: {}, hostPort: null, containerPort: null, composePolicy });

describe("the policy decision records which admin exceptions a deploy actually used", () => {
  it("names exactly the exception whose rule excused a violation, not the others", () => {
    const st = stance();
    buildComposeUpScript(app(SOCK, st));
    expect([...st.usedExceptionIds]).toEqual(["e-sock"]);
  });

  it("a compose that needs no exception uses none, even when exceptions exist", () => {
    const st = stance();
    buildComposeUpScript(app(PLAIN, st));
    expect([...st.usedExceptionIds]).toEqual([]);
  });

  it("when two exceptions cover the same rule, the one that runs longest is the one relied on (the other expiring first changes nothing)", () => {
    const st = stance({
      exceptions: [
        { id: "short", rules: ["docker-socket"], expiresAt: "2027-01-20T00:00:00.000Z" },
        { id: "long", rules: ["docker-socket", "privileged"], expiresAt: "2027-02-10T00:00:00.000Z" },
      ],
    });
    buildComposeUpScript(app(SOCK, st));
    expect([...st.usedExceptionIds]).toEqual(["long"]);
  });
});
