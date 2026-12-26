import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compare, fingerprint, flatten, holes, isPlural as isPluralText, namespaces, pluralForms, problem, readSources, readTexts } from "../../scripts/i18n/catalog.mjs";
import glossary from "./glossary.json";
import { LOCALES } from "./registry";
import { isPlural } from "./translate";

const ROOT = join(__dirname, "locales");
const en = readTexts(join(ROOT, "en"));
const others = LOCALES.filter((l) => l.id !== "en");

describe("the languages of the panel", () => {
  it("every folder is a registered language, and every language has a folder", () => {
    expect(readdirSync(ROOT).sort()).toEqual(LOCALES.map((l) => l.id).sort());
  });

  it.each(LOCALES)("$id loads every file of its folder", async ({ id, load }) => {
    expect(Object.keys(await load()).sort()).toEqual(namespaces(join(ROOT, id)));
  });

  it("no English text is empty by accident, and one with plural forms has those English needs", () => {
    // These two say that there is nothing to say.
    expect([...en].filter(([, text]) => text === "").map(([k]) => k)).toEqual(["servers.pm2Move.nodeSource.none", "servers.pm2Move.code.ok"]);
    expect([...en].filter(([, text]) => problem(text, text, "en") !== null).map(([k]) => k)).toEqual([]);
  });
});

describe.each(others)("the texts of $id", ({ id, ready }) => {
  const sources = readSources(join(__dirname, "sources", `${id}.json`));
  const found = compare(en, readTexts(join(ROOT, id)), id, { keep: glossary.keep, sources });

  it("each belong to an English one", () => expect(found.orphans).toEqual([]));
  it("carry the same values, plural forms and names", () => expect(found.problems).toEqual([]));
  // A language is offered only when it is whole: half a language reads as a mix.
  it.runIf(ready)("are all there, and none is older than its English one", () => {
    expect(found.missing).toEqual([]);
    expect(found.stale).toEqual([]);
  });
});

describe("the comparison", () => {
  it("takes the texts of nested groups, and plural forms as one text", () => {
    const tree = { a: { b: "x", c: { one: "{n} app", other: "{n} apps" } }, r: { other: "Other", disk: "Disk" } };
    expect([...flatten(tree).keys()]).toEqual(["a.b", "a.c", "r.other", "r.disk"]);
    for (const v of [tree.a.c, tree.r, tree.a, "x", null, { one: "x" }, ["x"]]) expect(isPluralText(v)).toBe(isPlural(v)); // the script and the panel agree
  });

  it("finds a text that lost a value, a form, a name or everything", () => {
    const forms = { one: "{n} app", other: "{n} apps" };
    expect(problem("Moved {n} apps", "{n} uygulama taşındı", "tr")).toBeNull();
    expect(problem("Moved {n} apps", "Uygulamalar taşındı", "tr")).toMatch(/values differ/);
    expect(problem("Save", "  ", "tr")).toBe("empty");
    expect(problem("", "", "tr")).toBeNull();
    expect(problem("", "Metin", "tr")).toMatch(/on purpose/);
    expect(problem(forms, { one: "Bir uygulama", other: "{n} uygulama" }, "tr")).toBeNull();
    expect(problem(forms, { one: "{m} uygulama", other: "{n} uygulama" }, "tr")).toMatch(/unknown value/);
    expect(problem(forms, { other: "{n} uygulama" }, "tr")).toBe("plural form missing: one");
    expect(problem(forms, "{n} uygulama", "tr")).toMatch(/one sentence/);
    expect(problem("Save", { one: "a", other: "b" }, "tr")).toMatch(/plural forms, but/);
    expect(problem("Restart Docker", "Docker'ı yeniden başlat", "tr", ["Docker"])).toBeNull();
    expect(problem("Restart Docker", "Motoru yeniden başlat", "tr", ["Docker"])).toBe("keep as written: Docker");
    expect(problem("Dockerfile", "Yapı dosyası", "tr", ["Docker"])).toBeNull(); // another word
  });

  it("asks each language for its own plural forms", () => {
    expect(pluralForms("en")).toEqual(["one", "other"]);
    expect(pluralForms("ja")).toEqual(["other"]);
    expect(pluralForms("pl")).toEqual(["few", "many", "one", "other"]);
    expect(holes("{b} {a} {b}")).toEqual(["a", "b"]);
  });

  it("notices an English text that changed after it was translated", () => {
    const now = new Map([["a", "New text"], ["b", "Same"], ["c", "Untracked"]]);
    const texts = new Map([["a", "Metin"], ["b", "Aynı"], ["c", "Metin"]]);
    expect(compare(now, texts, "tr", { sources: { a: fingerprint("Old text"), b: fingerprint("Same") } }).stale).toEqual(["a"]);
  });
});
