// Reading and comparing the panel's texts. Used by the tests in src/i18n and by scripts/i18n.mjs; no dependencies.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** @typedef {string | Record<string, string>} Text One sentence, or one per plural form. */
/** @typedef {Map<string, Text>} Texts By full key, e.g. "servers.title". */

const FORMS = new Set(["zero", "one", "two", "few", "many", "other"]);

/** Same rule as isPlural in src/i18n/translate.ts.
 * @param {unknown} v @returns {v is Record<string, string>} */
export function isPlural(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const all = Object.entries(v);
  return all.some(([k]) => k === "other") && all.every(([k, s]) => FORMS.has(k) && typeof s === "string");
}

/** @param {Record<string, any>} tree @param {string} [at] @param {Texts} [out] @returns {Texts} */
export function flatten(tree, at = "", out = new Map()) {
  for (const [k, v] of Object.entries(tree)) {
    if (typeof v === "string" || isPlural(v)) out.set(at + k, v);
    else if (v && typeof v === "object") flatten(v, `${at}${k}.`, out);
  }
  return out;
}

/** The namespaces of a language folder: file name without .json. @param {string} dir @returns {string[]} */
export const namespaces = (dir) => readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();

/** @param {string} dir @returns {Texts} */
export function readTexts(dir) {
  return flatten(Object.fromEntries(namespaces(dir).map((ns) => [ns, JSON.parse(readFileSync(join(dir, `${ns}.json`), "utf8"))])));
}

/** @param {Text} text @returns {string[]} */
const sentences = (text) => (typeof text === "string" ? [text] : Object.values(text));

/** The {values} of a text, sorted. @param {string} s @returns {string[]} */
export const holes = (s) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

/** The plural forms whole numbers of this language need. @param {string} lang @returns {string[]} */
export function pluralForms(lang) {
  const rules = new Intl.PluralRules(lang);
  const found = new Set(["other"]);
  for (let n = 0; n <= 200; n++) found.add(rules.select(n));
  return [...found].sort();
}

/**
 * What is wrong with one translated text, or null.
 * @param {Text} source @param {Text} text @param {string} lang @param {string[]} [keep] words that stay as they are
 * @returns {string | null}
 */
export function problem(source, text, lang, keep = []) {
  if (source === "") return text === "" ? null : "the English text is empty on purpose";
  if (sentences(text).some((s) => !s.trim())) return "empty";
  if (typeof source === "string" && typeof text !== "string") return "plural forms, but the English text has none";
  if (typeof source !== "string" && typeof text === "string") return "one sentence, but the English text has plural forms";
  const main = typeof text === "string" ? text : text.other;
  const sourceMain = typeof source === "string" ? source : source.other;
  if (typeof text !== "string") {
    const missing = pluralForms(lang).filter((f) => !(f in text));
    if (missing.length) return `plural form missing: ${missing.join(", ")}`;
  }
  if (holes(main).join() !== holes(sourceMain).join()) return `values differ: {${holes(sourceMain).join("} {")}} expected`;
  // "one server" may leave the number out, but no form may name a value nobody passes.
  if (sentences(text).some((s) => holes(s).some((h) => !holes(sourceMain).includes(h)))) return "a plural form names an unknown value";
  const lost = keep.filter((w) => names(sourceMain, w) && !main.includes(w));
  return lost.length ? `keep as written: ${lost.join(", ")}` : null;
}

/** @param {string} s @param {string} word */
const names = (s, word) => new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(s);

/** Identifies an English text, so a translation can tell that its source changed. @param {Text} text */
export const fingerprint = (text) => createHash("sha256").update(JSON.stringify(text)).digest("hex").slice(0, 10);

/** @param {string} file @returns {Record<string, string>} */
export const readSources = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

/**
 * @param {Texts} en @param {Texts} texts @param {string} lang
 * @param {{ keep?: string[], sources?: Record<string, string> }} [opts] `sources`: fingerprints of the English texts at the time of translation
 */
export function compare(en, texts, lang, { keep = [], sources = {} } = {}) {
  /** @type {string[]} */ const missing = [];
  /** @type {string[]} */ const stale = [];
  /** @type {string[]} */ const problems = [];
  const orphans = [...texts.keys()].filter((k) => !en.has(k));
  for (const [key, source] of en) {
    const text = texts.get(key);
    if (text === undefined) {
      if (source !== "") missing.push(key); // nothing to translate
      continue;
    }
    const bad = problem(source, text, lang, keep);
    if (bad) problems.push(`${key}: ${bad}`);
    if (sources[key] && sources[key] !== fingerprint(source)) stale.push(key);
  }
  return { missing, orphans, problems, stale };
}
