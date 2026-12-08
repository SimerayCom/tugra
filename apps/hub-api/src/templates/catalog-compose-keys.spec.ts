import { parse, stringify } from "yaml";
import { assertAllowedComposeKeys, assertSafeCompose } from "../deploy/compose-safety";
import { TEMPLATES } from "./catalog";

// Every bundled catalog template runs through the deploy-time KEY gate (the same one buildComposeUpScript applies to a
// stored compose). Only the key gate: curated templates legitimately mount docker.sock / run privileged, which the
// write-time VALUE checks of assertSafeCompose (for user composes) would refuse.
describe("bundled catalog vs the compose key allowlist", () => {
  it("covers a real catalog", () => {
    expect(Object.keys(TEMPLATES).length).toBeGreaterThanOrEqual(360);
  });

  it("every template passes the top-level + service key gate", () => {
    const failed: string[] = [];
    for (const [slug, t] of Object.entries(TEMPLATES)) {
      try {
        assertAllowedComposeKeys(t.composeFile);
      } catch (e) {
        failed.push(`${slug}: ${(e as Error).message}`);
      }
    }
    expect(failed).toEqual([]);
  });

  it("no bundled template names an external volume / network, an explicit engine name or a volume / network driver (the ownership rule)", () => {
    const failed: string[] = [];
    for (const [slug, t] of Object.entries(TEMPLATES)) {
      const d = parse(t.composeFile, { merge: true }) as { networks?: unknown; volumes?: unknown };
      try {
        assertSafeCompose(stringify({ services: { s: { image: "x" } }, networks: d.networks, volumes: d.volumes }), { project: "tugra_x", dataRoot: "/etc/tugra/compose/x", hubNetworks: [] });
      } catch (e) {
        failed.push(`${slug}: ${(e as Error).message}`);
      }
    }
    expect(failed).toEqual([]);
  });
});
