import { composeOverride, buildComposeUpScript } from "./compose-script";
import { buildComposeGitUpScript } from "./compose-git";
import type { AppSpec } from "./deploy-script";

// An app move carries the images a compose stack RUNS under refs the move owns. The target is deployed through a per-service override
// that points each carried service at its own ref and turns pulling off for it: `pull_policy: always` (or a floating tag) can then
// neither fetch a newer image over the carried one nor retag a ref another app uses.
const EXACT = "localhost/tugra-exact/app-abc:aaaaaaaaaaaa";
const FILE = "services:\n  web:\n    image: nginx:1.25\n    pull_policy: always\n  worker:\n    image: acme/worker:2\n";
const base = (over: Record<string, unknown> = {}): AppSpec => ({ id: "abc", source: "COMPOSE", composeFile: FILE, env: {}, hostPort: null, containerPort: null, ...over }) as unknown as AppSpec;
const decode = (script: string): string[] => [...script.matchAll(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > (\S+)/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"));

describe("the move's per-service override", () => {
  it("points a carried service at its own ref and disables pulling for it; services that were not carried are left alone", () => {
    const o = composeOverride(base({ composeCarry: { web: EXACT } }));
    expect(o).toMatch(/\n {2}web:\n(?: {4}.*\n)*? {4}image: "?localhost\/tugra-exact\/app-abc:aaaaaaaaaaaa"?\n/);
    expect(o).toMatch(/\n {2}web:\n(?: {4}.*\n)*? {4}pull_policy: never\n/);
    expect(o.split("worker:")[1]).not.toMatch(/image|pull_policy/); // the other service gets nothing from the carry
  });

  it("without a carry the override is byte-identical to before", () => {
    expect(composeOverride(base())).toBe(composeOverride(base({ composeCarry: {} })));
  });

  it("the stored-compose deploy writes that override and layers it with -f on up, ps and config (the user's YAML stays untouched)", () => {
    const script = buildComposeUpScript(base({ composeCarry: { web: EXACT } }));
    const written = decode(script).filter((t) => t.includes("pull_policy: never"));
    expect(written).toHaveLength(1);
    expect(script).toMatch(/docker compose --progress plain -p tugra_abc -f \S+ -f \S+docker-compose\.tugra\.yml --env-file \S+ up -d/);
    expect(decode(script).some((t) => t.includes("pull_policy: always"))).toBe(true); // the tenant's compose is still what is validated and stored
  });

  it("a carried service that the compose file does not have (or that builds) is not overridden", () => {
    const o = buildComposeUpScript(base({ composeCarry: { ghost: EXACT } }));
    expect(decode(o).filter((t) => t.includes("pull_policy: never"))).toHaveLength(0);
  });

  it("the git-compose deploy applies the override to the services of the RENDERED stack", () => {
    const git = base({ gitUrl: "https://github.com/acme/r.git", composePath: "docker-compose.yml", composeCarry: { web: EXACT, ghost: EXACT } });
    const script = buildComposeGitUpScript(git, "a".repeat(64), false, null, FILE);
    const written = decode(script).filter((t) => t.includes("pull_policy: never"));
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain("ghost");
    expect(script).toMatch(/-f \S*override\.yml --env-file/);
  });
});
