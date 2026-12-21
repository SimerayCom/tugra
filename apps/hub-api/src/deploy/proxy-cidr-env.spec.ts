import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunScript, proxyCidrEnvFlag, PROXY_CIDR_FALLBACK } from "./deploy-script";

const app = { id: "abc", name: "a", source: "IMAGE", image: "nginx:alpine" };
const runLine = (spec: object) => buildRunScript(spec as never, "v1").split("\n").find((l) => l.includes("docker run") && l.includes("--name"))!;

/** Run the flag's shell with a fake `docker` that answers the proxy network's label, and print what the container would get. */
function valueOn(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tpc-"));
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho '${label}'\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const flag = proxyCidrEnvFlag({ ...app, source: "IMAGE", proxyCidrEnv: true } as never);
  return execFileSync("sh", ["-c", `printf %s ${flag.replace(/^-e /, "")}`], { env: { PATH: `${dir}:/usr/bin:/bin` } }).toString();
}

describe("TUGRA_PROXY_CIDR (T003: opt-in per app)", () => {
  it("off (every existing app after the upgrade): the run line is unchanged", () => {
    expect(proxyCidrEnvFlag(app as never)).toBe("");
    expect(proxyCidrEnvFlag({ ...app, proxyCidrEnv: false } as never)).toBe("");
    expect(runLine(app)).not.toContain("TUGRA_PROXY_CIDR");
    expect(runLine({ ...app, proxyCidrEnv: false })).toBe(runLine(app));
  });

  it("on: the deploy's docker run carries it", () => {
    expect(runLine({ ...app, proxyCidrEnv: true })).toContain('-e "TUGRA_PROXY_CIDR=$(');
  });

  it("the app's own variable of that name wins (Tugra never overrides it)", () => {
    expect(proxyCidrEnvFlag({ ...app, proxyCidrEnv: true, env: { TUGRA_PROXY_CIDR: "203.0.113.7" } } as never)).toBe("");
  });

  it("never for a compose app (its file is resolved on the hub)", () => {
    expect(proxyCidrEnvFlag({ ...app, source: "COMPOSE", proxyCidrEnv: true } as never)).toBe("");
  });

  it("the value: the proxy's fixed address on a fixed-subnet server, the private ranges on an older one", () => {
    expect(valueOn("fixed-v1")).toBe("TUGRA_PROXY_CIDR=10.231.0.2/32");
    expect(valueOn("")).toBe(`TUGRA_PROXY_CIDR=${PROXY_CIDR_FALLBACK}`);
    expect(valueOn("something-else")).toBe(`TUGRA_PROXY_CIDR=${PROXY_CIDR_FALLBACK}`);
  });
});
