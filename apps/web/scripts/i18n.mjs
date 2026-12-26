#!/usr/bin/env node
// Working on the panel's languages. English (src/i18n/locales/en) is the source; every other folder is a translation.
//
//   node scripts/i18n.mjs status                      how far each language is
//   node scripts/i18n.mjs todo <lang> [file]          the English texts still to translate, as JSON: { "servers.title": "Servers", ... }
//   node scripts/i18n.mjs merge <lang> <file.json|->  adds translated texts in that same shape; wrong ones are named and nothing is written
//   node scripts/i18n.mjs accept <lang> [key...]      these translations still fit an English text that changed (no key: all without a mark)
//
// What has to stay in a translation: every {value}, the plural forms the language has, and the names in src/i18n/glossary.json.
// The tool sends nothing anywhere: who or what translates is outside it. A language is offered in the panel only after a
// person who speaks it has read it and `ready` is set in src/i18n/registry.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, namespaces, readSources, readTexts } from "./i18n/catalog.mjs";
import { accept, filesOf, indexOf, merge, untracked, worklist } from "./i18n/sync.mjs";

const I18N = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "i18n");
const folder = (lang) => join(I18N, "locales", lang);
const marksFile = (lang) => join(I18N, "sources", `${lang}.json`);
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

process.stdout.on("error", () => process.exit(0)); // the reader closed early, as `| head` does

const [command, lang, ...rest] = process.argv.slice(2);
const en = readTexts(folder("en"));
const { keep } = JSON.parse(readFileSync(join(I18N, "glossary.json"), "utf8"));
const languages = readdirSync(join(I18N, "locales")).filter((l) => l !== "en").sort();

if (command === "status") {
  for (const l of languages) {
    const texts = readTexts(folder(l));
    const sources = readSources(marksFile(l));
    const r = compare(en, texts, l, { keep, sources });
    const done = en.size - r.missing.length;
    console.log(`${l}: ${done} of ${en.size} texts (${Math.floor((done / en.size) * 100)}%), ${r.stale.length} older than the English one, ${untracked(texts, sources).length} without a mark`);
    for (const k of r.orphans) console.log(`  no such English text: ${k}`);
    for (const p of r.problems) console.log(`  ${p}`);
  }
  process.exit(0);
}

if (!["todo", "merge", "accept"].includes(command ?? "")) fail("usage: i18n.mjs status | todo <lang> [file] | merge <lang> <file.json|-> | accept <lang> [key...]");
if (!lang || lang === "en" || !/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(lang)) fail("Name a language other than English, such as tr or pt-BR.");

const isNew = !existsSync(folder(lang));
if (isNew && command === "accept") fail(`There is no ${lang} yet.`);
const texts = isNew ? new Map() : readTexts(folder(lang));
const sources = readSources(marksFile(lang));
const saveMarks = (marks) => {
  mkdirSync(dirname(marksFile(lang)), { recursive: true });
  writeFileSync(marksFile(lang), json(marks));
};

if (command === "todo") {
  if (rest[0] && !namespaces(folder("en")).includes(rest[0])) fail(`There is no ${rest[0]}.json in English.`);
  process.stdout.write(json(worklist(en, texts, lang, sources, rest[0])));
}

if (command === "accept") {
  const unknown = rest.filter((k) => !texts.has(k) || !en.has(k));
  if (unknown.length) fail(`No translation of: ${unknown.join(", ")}`);
  const keys = rest.length ? rest : untracked(texts, sources);
  saveMarks(accept(en, texts, sources, keys));
  console.log(`${keys.length} marked.`);
}

if (command === "merge") {
  if (!rest[0]) fail("Name the file with the translated texts, or - to read them from the input.");
  let added;
  try {
    added = JSON.parse(readFileSync(rest[0] === "-" ? 0 : rest[0], "utf8"));
  } catch (e) {
    fail(`Could not read the texts: ${e.message}`);
  }
  if (!added || typeof added !== "object" || Array.isArray(added)) fail('The texts have to be one object: { "servers.title": "..." }');
  const result = merge(en, texts, added, lang, { keep, sources });
  if (result.errors.length) fail(`${result.errors.join("\n")}\nNothing was written.`);

  const before = isNew ? [] : namespaces(folder(lang));
  const enTree = Object.fromEntries(namespaces(folder("en")).map((ns) => [ns, JSON.parse(readFileSync(join(folder("en"), `${ns}.json`), "utf8"))]));
  const files = filesOf(enTree, result.texts);
  mkdirSync(folder(lang), { recursive: true });
  for (const ns of new Set(Object.keys(added).map((k) => k.split(".")[0]))) writeFileSync(join(folder(lang), `${ns}.json`), json(files[ns]));
  const after = namespaces(folder(lang));
  if (after.length !== before.length) writeFileSync(join(folder(lang), "index.ts"), indexOf(after));
  saveMarks(result.sources);
  console.log(`${Object.keys(added).length} texts written to ${lang}.`);
  if (isNew) console.log(`Add ${lang} to src/i18n/registry.ts with ready: false.`);
}
