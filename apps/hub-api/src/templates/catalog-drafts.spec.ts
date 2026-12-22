import { parse } from "yaml";
import { assertSafeCompose } from "../deploy/compose-safety";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { TEMPLATES, buildCatalog, templateMetaList } from "./catalog";
import { DRAFT_TEMPLATES } from "./catalog-drafts";
import { minioServices } from "../object-backups/minio-source";
import { toManifest, validateInstallFields } from "./template-manifest";
import { resolveVariables } from "./template-resolver";

type Compose = { services: Record<string, { image?: string; environment?: Record<string, string>; volumes?: string[] }>; volumes?: Record<string, unknown> };
const doc = (yaml: string) => parse(yaml) as Compose;

describe("draft templates (written before their image is released)", () => {
  const slugs = Object.keys(DRAFT_TEMPLATES);

  it("there is a Mahzen draft, waiting for the first release of its image", () => {
    expect(slugs).toContain("mahzen");
    expect(DRAFT_TEMPLATES.mahzen.waitsFor).toMatch(/ghcr\.io\/simeraycom\/mahzen/);
  });

  it("the Mahzen draft opens on an empty volume: it asks Mahzen to make the data directory (MAHZEN_INIT), on a named volume", () => {
    const d = parse(DRAFT_TEMPLATES.mahzen.composeFile) as { services: Record<string, { environment?: Record<string, string>; volumes?: string[] }>; volumes?: Record<string, unknown> };
    expect(Object.keys(d.services)).toEqual(["mahzen"]); // no one-shot init service: compose would run it again on every up
    expect(d.services.mahzen.environment?.MAHZEN_INIT).toBe("1");
    const vol = (d.services.mahzen.volumes ?? [])[0].split(":")[0];
    expect(Object.keys(d.volumes ?? {})).toContain(vol); // a named volume, never a host path that may be an unmounted disk
    expect(minioServices({ source: "COMPOSE", image: null, composeFile: DRAFT_TEMPLATES.mahzen.composeFile, composeAdopt: null })).toEqual(["mahzen"]);
  });

  it("object backups find the storage server of every catalog template that runs MinIO or Mahzen", () => {
    const withS3 = Object.values(TEMPLATES).filter((t) => /image:\s*['"]?[^\s'"]*(minio|mahzen)/i.test(t.composeFile));
    expect(withS3.length).toBeGreaterThan(3);
    for (const t of withS3) expect([t.slug, minioServices({ source: "COMPOSE", image: null, composeFile: t.composeFile, composeAdopt: null }).length > 0]).toEqual([t.slug, true]);
  });

  it("a draft is not in the catalog: not listed, not found, so it cannot be installed", () => {
    const catalog = new TemplateCatalogService({} as never); // the bundled catalog, built in the constructor before any IO
    for (const slug of slugs) {
      expect(TEMPLATES[slug]).toBeUndefined();
      expect(buildCatalog()[slug]).toBeUndefined();
      expect(templateMetaList().some((m) => m.slug === slug)).toBe(false);
      expect(catalog.get(slug)).toBeUndefined(); // createFromTemplate answers 404 "template not found" for exactly this
      expect(catalog.metaList().some((m) => m.slug === slug)).toBe(false);
    }
  });

  it("a draft would fit in the catalog the day it moves there: safe compose, pinned images, declared volumes, its own host ports", () => {
    const taken = new Set<string>();
    for (const tpl of Object.values(TEMPLATES)) for (const m of tpl.composeFile.matchAll(/"(\d+):\d+"/g)) taken.add(m[1]);
    for (const [slug, tpl] of Object.entries(DRAFT_TEMPLATES)) {
      expect(tpl.slug).toBe(slug);
      expect(() => assertSafeCompose(tpl.composeFile)).not.toThrow();
      const d = doc(tpl.composeFile);
      for (const svc of Object.values(d.services)) {
        expect(svc.image).toMatch(/:[A-Za-z0-9._-]+$/);
        expect(svc.image).not.toMatch(/:(latest|main|master|edge|nightly)$/);
        for (const v of svc.volumes ?? []) {
          const name = v.split(":")[0];
          if (!name.startsWith("/") && !name.startsWith(".")) expect(Object.keys(d.volumes ?? {})).toContain(name);
        }
      }
      for (const m of tpl.composeFile.matchAll(/"(\d+):\d+"/g)) expect(taken.has(m[1])).toBe(false);
      expect(toManifest(tpl).exposure?.length).toBeGreaterThan(0);
    }
  });

  it("Mahzen: a generated root password, and the region is a field of the install form (Mahzen's own default unless chosen)", () => {
    const tpl = DRAFT_TEMPLATES.mahzen;
    const env = doc(tpl.composeFile).services.mahzen.environment ?? {};
    expect(env.MAHZEN_ROOT_PASSWORD).toBe("${MAHZEN_ROOT_PASSWORD}");
    expect(env.MAHZEN_REGION).toBe("${MAHZEN_REGION}");
    const manifest = toManifest(tpl);
    expect(manifest.fields?.map((f) => f.key)).toEqual(["MAHZEN_ROOT_PASSWORD", "MAHZEN_REGION"]);
    expect(manifest.fields?.find((f) => f.key === "MAHZEN_REGION")).toMatchObject({ type: "text", default: "us-east-1" });
    for (const ok of ["eu-central-1", "us-east-1", "fsn1", ""]) expect(() => validateInstallFields({ MAHZEN_REGION: ok }, manifest.fields)).not.toThrow();
    for (const bad of ["EU Central", "eu_central_1", "-eu", "eu-", "a".repeat(33), "eu-central-1; rm"]) expect(() => validateInstallFields({ MAHZEN_REGION: bad }, manifest.fields)).toThrow(/MAHZEN_REGION/);
    expect(manifest.variables?.MAHZEN_REGION).toBeUndefined(); // a field, not a silent variable
    const ctx = { appName: "storage" };
    expect(resolveVariables(manifest, ctx).MAHZEN_REGION).toBe("us-east-1");
    expect(resolveVariables(manifest, { ...ctx, userFields: { MAHZEN_REGION: "eu-central-1" } }).MAHZEN_REGION).toBe("eu-central-1");
  });
});
