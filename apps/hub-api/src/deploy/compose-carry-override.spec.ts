import { composeOverride, buildComposeUpScript, effectiveComposeCarry } from "./compose-script";
import { buildComposeGitUpScript } from "./compose-git";
import type { AppSpec } from "./deploy-script";

// An app move carries the images a compose stack RUNS under refs the move owns. The deploy is layered with a per-service override
// that points each carried service at its own ref and turns pulling off for it: `pull_policy: always` (or a floating tag) can then
// neither fetch a newer image over the carried one nor retag a ref another app uses. The carry is DURABLE: it applies to every deploy of
// the app on that server, but only while the service still declares the image it was carried for.
const EXACT = "localhost/tugra-exact/app-abc:aaaaaaaaaaaa";
const rec = (original = "nginx:1.25") => ({ exact: EXACT, original });
const FILE = "services:\n  web:\n    image: nginx:1.25\n    pull_policy: always\n  worker:\n    image: acme/worker:2\n";
const base = (over: Record<string, unknown> = {}): AppSpec => ({ id: "abc", source: "COMPOSE", composeFile: FILE, env: {}, hostPort: null, containerPort: null, ...over }) as unknown as AppSpec;
const decode = (script: string): string[] => [...script.matchAll(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > (\S+)/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"));

describe("the move's per-service override", () => {
  it("points a carried service at its own ref and disables pulling for it; services that were not carried are left alone", () => {
    const o = composeOverride(base({ composeCarry: { web: rec() } }));
    expect(o).toMatch(/\n {2}web:\n(?: {4}.*\n)*? {4}image: "?localhost\/tugra-exact\/app-abc:aaaaaaaaaaaa"?\n/);
    expect(o).toMatch(/\n {2}web:\n(?: {4}.*\n)*? {4}pull_policy: never\n/);
    expect((o.split("worker:")[1] ?? "")).not.toMatch(/image|pull_policy/); // the other service gets nothing from the carry
  });

  it("without a carry the override is byte-identical to before", () => {
    expect(composeOverride(base())).toBe(composeOverride(base({ composeCarry: {} })));
  });

  it("a service named like an Object.prototype member (constructor, toString) is never read as carried", () => {
    const file = "services:\n  constructor:\n    image: x:1\n  toString:\n    image: y:1\n  web:\n    image: nginx:1.25\n";
    const o = composeOverride(base({ composeFile: file, composeCarry: { web: rec() } }), ["constructor", "toString", "web"]);
    expect(o).not.toContain("undefined");
    expect(o).not.toMatch(/constructor:\n(?: {4}.*\n)*? {4}image:/);
    expect(o).not.toMatch(/toString:\n(?: {4}.*\n)*? {4}image:/);
    expect(o).toMatch(/web:\n(?: {4}.*\n)*? {4}pull_policy: never/);
  });

  it("the stored-compose deploy writes that override and layers it with -f on up, ps and config (the user's YAML stays untouched)", () => {
    const script = buildComposeUpScript(base({ composeCarry: { web: rec() } }));
    const written = decode(script).filter((t) => t.includes("pull_policy: never"));
    expect(written).toHaveLength(1);
    expect(script).toMatch(/docker compose --progress plain -p tugra_abc -f \S+ -f \S+docker-compose\.tugra\.yml --env-file \S+ up -d/);
    expect(decode(script).some((t) => t.includes("pull_policy: always"))).toBe(true); // the tenant's compose is still what is validated and stored
  });

  it("a carried service that the compose file does not have (or that builds) is not overridden", () => {
    const o = buildComposeUpScript(base({ composeCarry: { ghost: rec() } }));
    expect(decode(o).filter((t) => t.includes("pull_policy: never"))).toHaveLength(0);
  });

  it("the carry applies only while the service still declares the image it was carried for: a deliberate image change drops it", () => {
    const edited = FILE.replace("nginx:1.25", "nginx:1.27");
    const o = buildComposeUpScript(base({ composeFile: edited, composeCarry: { web: rec("nginx:1.25") } }));
    expect(decode(o).filter((t) => t.includes("pull_policy: never"))).toHaveLength(0);
    expect(decode(o).join("\n")).toContain("nginx:1.27"); // the new image is what runs (pulled as for any deploy)
    const same = buildComposeUpScript(base({ composeCarry: { web: rec("nginx:1.25") } }));
    expect(decode(same).filter((t) => t.includes("pull_policy: never"))).toHaveLength(1);
  });

  it("the declared image is compared as the hub resolves it (variables interpolated), not as the stored text reads", () => {
    const file = "services:\n  web:\n    image: nginx:${TAG}\n";
    const on = buildComposeUpScript(base({ composeFile: file, env: { TAG: "1.25" }, composeCarry: { web: rec("nginx:1.25") } }));
    expect(decode(on).filter((t) => t.includes("pull_policy: never"))).toHaveLength(1);
    const off = buildComposeUpScript(base({ composeFile: file, env: { TAG: "1.99" }, composeCarry: { web: rec("nginx:1.25") } }));
    expect(decode(off).filter((t) => t.includes("pull_policy: never"))).toHaveLength(0);
  });

  it("effectiveComposeCarry: a ref that is not a Tugra-owned local tag, or a service that builds, never gets through", () => {
    const f = "services:\n  web:\n    image: nginx:1.25\n  api:\n    build: .\n";
    expect(effectiveComposeCarry({ web: { exact: "evil:latest", original: "nginx:1.25" }, api: rec("x") }, f)).toEqual({});
    expect(effectiveComposeCarry({ web: rec() }, f)).toEqual({ web: rec() });
  });

  it("the git-compose deploy applies the override to the services of the RENDERED stack, by the same rule", () => {
    const git = base({ gitUrl: "https://github.com/acme/r.git", composePath: "docker-compose.yml", composeCarry: { web: rec(), ghost: rec() } });
    const script = buildComposeGitUpScript(git, "a".repeat(64), false, null, FILE);
    const written = decode(script).filter((t) => t.includes("pull_policy: never"));
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain("ghost");
    expect(script).toMatch(/-f \S*override\.yml --env-file/);
    const changed = buildComposeGitUpScript(git, "a".repeat(64), false, null, FILE.replace("nginx:1.25", "nginx:1.30"));
    expect(decode(changed).filter((t) => t.includes("pull_policy: never"))).toHaveLength(0);
  });
});
