import { imageRegistryHost, parsePullCheck, pullCheckScript, registryUrlHost } from "./registry-host";

describe("registry of an image", () => {
  it("names the registry host, Docker Hub for a bare or namespaced name", () => {
    expect(imageRegistryHost("nginx:1.27")).toBe("docker.io");
    expect(imageRegistryHost("acme/app:2")).toBe("docker.io");
    expect(imageRegistryHost("ghcr.io/acme/app@sha256:" + "a".repeat(64))).toBe("ghcr.io");
    expect(imageRegistryHost("registry.example.com:5000/team/app:1")).toBe("registry.example.com:5000");
    expect(imageRegistryHost("index.docker.io/library/redis")).toBe("docker.io");
    expect(registryUrlHost(null)).toBe("docker.io");
    expect(registryUrlHost("https://GHCR.io/")).toBe("ghcr.io");
  });

  it("the check script names only plain image references and says nothing but marks", () => {
    const s = pullCheckScript(["ghcr.io/acme/app:1", "bad'; rm -rf /"]);
    expect(s).toContain("docker manifest inspect 'ghcr.io/acme/app:1'");
    expect(s).not.toContain("rm -rf /");
  });

  it("reads ok, a login wall, and treats anything else as unknown (never ok)", () => {
    const imgs = ["a/b:1", "ghcr.io/x/y:2", "c/d:3"];
    const m = parsePullCheck("TUGRA_PULLCHECK 0 0 0\nTUGRA_PULLCHECK 1 1 1\nnoise", imgs);
    expect([...m.entries()]).toEqual([["a/b:1", "ok"], ["ghcr.io/x/y:2", "auth"], ["c/d:3", "unknown"]]);
  });
});
