import { parse } from "yaml";
import { assertSafeCompose } from "../deploy/compose-safety";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { TEMPLATES, buildCatalog, templateMetaList } from "./catalog";
import { DRAFT_TEMPLATES } from "./catalog-drafts";
import { toManifest } from "./template-manifest";

type Compose = { services: Record<string, { image?: string; environment?: Record<string, string>; volumes?: string[] }>; volumes?: Record<string, unknown> };
const doc = (yaml: string) => parse(yaml) as Compose;

describe("draft templates (written before their image is released)", () => {
  const slugs = Object.keys(DRAFT_TEMPLATES);

  it("there is a Mahzen draft, waiting for the first release of its image", () => {
    expect(slugs).toContain("mahzen");
    expect(DRAFT_TEMPLATES.mahzen.waitsFor).toMatch(/ghcr\.io\/simeraycom\/mahzen/);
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

  it("Mahzen: a generated root password, and the region is an install-time value that defaults to Mahzen's own default", () => {
    const tpl = DRAFT_TEMPLATES.mahzen;
    const env = doc(tpl.composeFile).services.mahzen.environment ?? {};
    expect(env.MAHZEN_ROOT_PASSWORD).toBe("${MAHZEN_ROOT_PASSWORD}");
    expect(env.MAHZEN_REGION).toBe("${MAHZEN_REGION}");
    const manifest = toManifest(tpl);
    expect(manifest.fields?.map((f) => f.key)).toContain("MAHZEN_ROOT_PASSWORD");
    expect(manifest.variables?.MAHZEN_REGION).toBe("us-east-1");
  });
});
