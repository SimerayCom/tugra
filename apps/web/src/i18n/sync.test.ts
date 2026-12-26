import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fingerprint, flatten, namespaces, readSources, readTexts } from "../../scripts/i18n/catalog.mjs";
import { accept, filesOf, indexOf, merge, untracked, worklist } from "../../scripts/i18n/sync.mjs";
import { LOCALES } from "./registry";

const tree = { nav: { apps: "Apps", import: "Import" }, servers: { title: "Servers", count: { one: "{n} server", other: "{n} servers" }, room: { docker: "Docker of {name}" } } };
const en = flatten(tree);
const opts = { keep: ["Docker"], sources: {} };

describe("translating the panel (scripts/i18n.mjs)", () => {
  it("asks for what is missing and for what changed in English since, one file at a time when told to", () => {
    const tr = new Map([["nav.apps", "Uygulamalar"], ["servers.title", "Sunucular"]]);
    const marks = { "nav.apps": fingerprint("Applications"), "servers.title": fingerprint("Servers") };
    expect(Object.keys(worklist(en, tr, "tr", marks))).toEqual(["nav.apps", "nav.import", "servers.count", "servers.room.docker"]);
    expect(worklist(en, tr, "tr", marks, "nav")).toEqual({ "nav.apps": "Apps", "nav.import": "Import" });
  });

  it("adds translated texts and remembers the English they were made from", () => {
    const r = merge(en, new Map(), { "servers.title": "Sunucular", "servers.count": { one: "{n} sunucu", other: "{n} sunucu" } }, "tr", opts);
    expect(r.errors).toEqual([]);
    expect(r.texts.get("servers.title")).toBe("Sunucular");
    expect(r.sources).toEqual({ "servers.count": fingerprint(tree.servers.count), "servers.title": fingerprint("Servers") });
    expect(untracked(r.texts, r.sources)).toEqual([]);
  });

  it("adds nothing when one text is wrong, and names each wrong one", () => {
    const before = new Map([["nav.apps", "Uygulamalar"]]);
    const r = merge(en, before, { "nav.import": "İçe aktar", "nav.gone": "x", "servers.title": { a: 1 }, "servers.count": { other: "{n} sunucu" }, "servers.room.docker": "{name} kapsayıcıları" }, "tr", opts);
    expect(r.errors).toEqual([
      "nav.gone: no such English text",
      "servers.title: not a text",
      "servers.count: plural form missing: one",
      "servers.room.docker: keep as written: Docker",
    ]);
    expect(r.texts).toBe(before);
    expect(r.sources).toEqual({});
  });

  it("a text that still fits is marked again without being translated again", () => {
    const tr = new Map([["nav.apps", "Uygulamalar"]]);
    const old = { "nav.apps": fingerprint("Applications") };
    expect(Object.keys(worklist(en, tr, "tr", accept(en, tr, old, ["nav.apps", "nav.import"]), "nav"))).toEqual(["nav.import"]);
  });

  it("writes the files in the order of the English ones, and only those with a text", () => {
    const tr = new Map<string, string>([["servers.room.docker", "{name} Docker'ı"], ["servers.title", "Sunucular"]]);
    expect(JSON.stringify(filesOf(tree, tr))).toBe(JSON.stringify({ servers: { title: "Sunucular", room: { docker: "{name} Docker'ı" } } }));
  });

  it.each(LOCALES.filter((l) => l.id !== "en"))("the index of $id is the one the tool writes, and its marks belong to its texts", ({ id }) => {
    const dir = join(__dirname, "locales", id);
    expect(readFileSync(join(dir, "index.ts"), "utf8")).toBe(indexOf(namespaces(dir)));
    const texts = readTexts(dir);
    expect(Object.keys(readSources(join(__dirname, "sources", `${id}.json`))).filter((k) => !texts.has(k))).toEqual([]);
  });
});
