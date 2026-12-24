import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { traefikLabels, type TraefikLabelInput } from "../deploy/deploy-script";
import { buildLiveGateScript, parseLiveGate } from "./cutover-scripts";

/** The script run by a real shell against a `docker` that prints these containers the way `docker inspect --format` does. */
function run(host: string, containers: string[][] | "ps-fails" | "inspect-fails") {
  const dir = mkdtempSync(join(tmpdir(), "live-gate-"));
  try {
    const list = Array.isArray(containers) ? containers : [["a=b"]];
    const text = list.map((labels) => ["TUGRA_CTR", ...labels.map((l) => l.replace("=", " = "))].join("\n")).join("\n\n");
    writeFileSync(join(dir, "labels"), text);
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\ncase "$1" in\nps) ${containers === "ps-fails" ? "exit 1" : `printf '%s\\n' ${list.map((_, i) => `c${i}`).join(" ")}`};;\ninspect) cat "${dir}/labels"; ${containers === "inspect-fails" ? "exit 1" : "exit 0"};;\nesac\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("sh", ["-c", buildLiveGateScript(host)], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
    return parseLiveGate({ exitCode: r.status ?? 1, output: r.stdout });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const app = (domain: string, ipAllowlist: string[], over: Partial<TraefikLabelInput> = {}) => traefikLabels({ id: "app1", domain, containerPort: 80, certType: "le-http", ipAllowlist, ...over } as TraefikLabelInput);

describe("buildLiveGateScript", () => {
  it("reads the running container's own allow-list for the host that was asked", () => {
    expect(run("a.example.com", [app("a.example.com", ["127.0.0.1/32"])])).toBe("closed");
    expect(run("a.example.com", [app("a.example.com", ["127.0.0.1"])])).toBe("closed");
    expect(run("a.example.com", [app("A.Example.com", ["127.0.0.1/32"], { domainRedirect: "root", pathPrefix: "/api" })])).toBe("closed");
    expect(run("a.example.com", [app("a.example.com", ["10.0.0.0/8"])])).toBe("open");
    expect(run("a.example.com", [app("a.example.com", ["127.0.0.1/32", "10.0.0.0/8"])])).toBe("open");
    expect(run("a.example.com", [app("a.example.com", [])])).toBe("open");
  });

  it("another host's closed container says nothing, the old one of a rolling deploy does", () => {
    expect(run("a.example.com", [app("a.example.com", []), app("b.a.example.com", ["127.0.0.1/32"])])).toBe("open");
    expect(run("a.example.com", [app("a.example.com", []), app("a.example.com", ["127.0.0.1/32"])])).toBe("closed");
    expect(run("a.example.com", [])).toBe("open");
  });

  it("a Docker that does not answer is not an open app", () => {
    expect(run("a.example.com", "ps-fails")).toBeNull();
    expect(run("a.example.com", "inspect-fails")).toBeNull();
    expect(parseLiveGate(null)).toBeNull();
  });
});
