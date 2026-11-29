import { Logger } from "@nestjs/common";
import { RunWorld, defaultPlan } from "../../core/testing/run-world";
import type { RegistryPull } from "./import-ports";

jest.setTimeout(30_000);
beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "error").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

const IMG = "ghcr.io/acme/api:1.4";
const plan = () =>
  defaultPlan({
    items: [
      { itemRef: "app:_:api", kind: "app", name: "api", proposed: { source: "IMAGE", image: IMG, domain: "api.example.com" }, risks: [], dependsOn: [] },
      { itemRef: "app:_:web", kind: "app", name: "web", proposed: { source: "GIT", domain: "web.example.com" }, risks: [], dependsOn: [] },
    ],
  });

function world(answer: Omit<RegistryPull, "image" | "registry">) {
  const w = new RunWorld();
  w.port.plan_ = plan();
  const asked: string[][] = [];
  (w.port as unknown as { registryPullCheck: unknown }).registryPullCheck = async (_u: string, input: { images: string[] }) => {
    asked.push(input.images);
    return input.images.map((image) => ({ image, registry: "ghcr.io", ...answer }));
  };
  return { w, asked };
}
const check = async (w: RunWorld, id: string) => (await w.view(id)).steps.find((s) => s.key === "PREFLIGHT")!.gate!.checks.find((c) => c.id === "preflight.registry-login");

describe("PREFLIGHT: a registry image that needs a login", () => {
  it("only the plan's registry images are checked", async () => {
    const { w, asked } = world({ state: "ok", teamLogin: false });
    const id = await w.run();
    expect(asked[0]).toEqual([IMG]);
    expect(await check(w, id)).toBeUndefined();
  });

  it("a copy does not start while the team has no login for it (the deploy after the freeze would fail), naming the apps", async () => {
    const { w } = world({ state: "auth", teamLogin: false });
    const id = await w.run();
    expect(await check(w, id)).toMatchObject({ status: "fail", code: "preflight.registry-login-needed", params: { registry: "ghcr.io", apps: ["api"] } });
    expect(w.stepStatus(id, "PREFLIGHT")).not.toBe("PASSED");
  });

  it("with the team's login it passes (the import gives it to the app)", async () => {
    const { w } = world({ state: "auth", teamLogin: true });
    const id = await w.run();
    expect(await check(w, id)).toMatchObject({ status: "pass", code: "preflight.registry-login-ok" });
  });

  it("a pull the target could not classify (no answer, a timeout) is named per registry, not silent", async () => {
    const { w } = world({ state: "unknown", teamLogin: false });
    const id = await w.run();
    expect(await check(w, id)).toMatchObject({ status: "warn", code: "preflight.registry-unknown", params: { registry: "ghcr.io", apps: ["api"] } });
  });

  it("an unclassified pull with the team's login says nothing more (the login is given either way)", async () => {
    const { w } = world({ state: "unknown", teamLogin: true });
    const id = await w.run();
    expect(await check(w, id)).toBeUndefined();
  });
});
