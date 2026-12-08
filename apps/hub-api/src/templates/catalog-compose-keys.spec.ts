import { parse, stringify } from "yaml";
import { buildEffectiveCompose } from "../deploy/compose-effective";
import { inferComposeWeb } from "../deploy/compose-web";
import { reproduceTemplateCompose } from "./template-provenance";
import { rewriteHostPorts, substituteSelfUrls } from "./install-compose";
import { toManifest } from "./template-manifest";
import { assertAllowedComposeKeys, assertSafeCompose, collectTemplateExceptions } from "../deploy/compose-safety";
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

  it("every bundled template deploys under the SCOPED policy: resolved by the hub, excused only the directives it carries itself", () => {
    const failed: string[] = [];
    for (const [slug, t] of Object.entries(TEMPLATES)) {
      const env: Record<string, string> = {};
      for (const m of t.composeFile.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) env[m[1]] = "value1";
      try {
        buildEffectiveCompose(t.composeFile, env, { project: "tugra_x", dataRoot: "/etc/tugra/compose/x", exceptions: new Set(collectTemplateExceptions(t.composeFile)) });
      } catch (e) {
        failed.push(`${slug}: ${(e as Error).message}`);
      }
    }
    expect(failed).toEqual([]);
  });

  it("the exceptions are narrow: `<service>|<directive>:<value>` entries, never a blanket", () => {
    const sock = Object.values(TEMPLATES).map((t) => collectTemplateExceptions(t.composeFile)).filter((ex) => ex.some((e) => /\|bind:.*docker\.sock/.test(e)));
    expect(sock.length).toBeGreaterThan(5);
    for (const t of Object.values(TEMPLATES)) {
      for (const e of collectTemplateExceptions(t.composeFile)) expect(e).toMatch(/^[^|]+\|[a-z_]+(:|$)/);
    }
  });

  it("provenance can be re-derived from what install persisted, for every bundled template (the backfill's check)", () => {
    let verified = 0;
    for (const [slug, tpl] of Object.entries(TEMPLATES)) {
      const manifest = toManifest(tpl);
      const exposures = manifest.exposure ?? [];
      const mounts = manifest.mounts ?? [];
      const allocated = exposures.map((_, i) => 20001 + i);
      const { compose, portMappings, mounts: rm } = rewriteHostPorts(manifest.composeFile, exposures, allocated, mounts);
      const web = tpl.web ?? inferComposeWeb(compose);
      const domain = "t-ab12cd.1-2-3-4.sslip.io";
      const installed = substituteSelfUrls(compose, portMappings, { domain, https: false, serverIp: "1.2.3.4", web }, rm).compose;
      const again = reproduceTemplateCompose(tpl, { portMappings, domain, https: false, serverIp: "1.2.3.4" });
      if (again === installed) verified++;
      else throw new Error(`${slug}: not reproducible`);
      // an edited / overridden compose is NOT the catalog output
      expect(reproduceTemplateCompose(tpl, { portMappings, domain, https: false, serverIp: "1.2.3.4" })).not.toBe(installed + "\n# edited");
    }
    expect(verified).toBe(Object.keys(TEMPLATES).length);
  });
});

