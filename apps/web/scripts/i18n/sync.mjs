// What scripts/i18n.mjs does to the texts, apart from reading arguments and files. No dependencies.
import { compare, fingerprint, isPlural, problem } from "./catalog.mjs";

/** @typedef {import("./catalog.mjs").Text} Text */
/** @typedef {import("./catalog.mjs").Texts} Texts */

/**
 * The English texts someone still has to translate: those without a translation, and those that changed since.
 * @param {Texts} en @param {Texts} texts @param {string} lang @param {Record<string, string>} sources @param {string} [ns] only this file
 * @returns {Record<string, Text>}
 */
export function worklist(en, texts, lang, sources, ns) {
  const { missing, stale } = compare(en, texts, lang, { sources });
  const wanted = new Set([...missing, ...stale]);
  return Object.fromEntries([...en].filter(([k]) => wanted.has(k) && (!ns || k.startsWith(`${ns}.`))));
}

/** The keys of a language that say nothing about the English text they were made from. @param {Texts} texts @param {Record<string, string>} sources */
export const untracked = (texts, sources) => [...texts.keys()].filter((k) => !sources[k]);

/**
 * Adds translations to a language. Nothing is added when one of them is wrong.
 * @param {Texts} en @param {Texts} texts @param {Record<string, unknown>} added @param {string} lang
 * @param {{ keep?: string[], sources?: Record<string, string> }} [opts]
 * @returns {{ errors: string[], texts: Texts, sources: Record<string, string> }}
 */
export function merge(en, texts, added, lang, { keep = [], sources = {} } = {}) {
  /** @type {string[]} */ const errors = [];
  const next = new Map(texts);
  const marks = { ...sources };
  for (const [key, text] of Object.entries(added)) {
    const source = en.get(key);
    if (source === undefined) { errors.push(`${key}: no such English text`); continue; }
    if (typeof text !== "string" && !isPlural(text)) { errors.push(`${key}: not a text`); continue; }
    const bad = problem(source, text, lang, keep);
    if (bad) { errors.push(`${key}: ${bad}`); continue; }
    next.set(key, text);
    marks[key] = fingerprint(source);
  }
  return errors.length ? { errors, texts, sources } : { errors, texts: next, sources: sorted(marks) };
}

/** Says that the translations of these keys fit the English of today. @param {Texts} en @param {Texts} texts @param {Record<string, string>} sources @param {string[]} keys */
export function accept(en, texts, sources, keys) {
  const marks = { ...sources };
  for (const k of keys) {
    const source = en.get(k);
    if (source !== undefined && texts.has(k)) marks[k] = fingerprint(source);
  }
  return sorted(marks);
}

/** @param {Record<string, string>} o */
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * The files of a language, each in the order of its English one, so a change reads as a change and not as a move.
 * @param {Record<string, any>} enTree the English files by name @param {Texts} texts
 * @returns {Record<string, Record<string, any>>} only the files that have a text
 */
export function filesOf(enTree, texts) {
  /** @param {Record<string, any>} tree @param {string} at @returns {Record<string, any>} */
  const pick = (tree, at) => {
    /** @type {Record<string, any>} */ const out = {};
    for (const [k, v] of Object.entries(tree)) {
      if (typeof v === "string" || isPlural(v)) {
        const text = texts.get(at + k);
        if (text !== undefined) out[k] = text;
      } else if (v && typeof v === "object") {
        const inner = pick(v, `${at}${k}.`);
        if (Object.keys(inner).length) out[k] = inner;
      }
    }
    return out;
  };
  return Object.fromEntries(Object.entries(enTree).map(([ns, tree]) => [ns, pick(tree, `${ns}.`)]).filter(([, tree]) => Object.keys(tree).length));
}

/** The index of a language folder. @param {string[]} names file names without .json */
export function indexOf(names) {
  const id = (/** @type {string} */ ns) => (ns === "import" ? "importNs" : ns); // a reserved word
  const imports = names.map((ns) => `import ${id(ns)} from "./${ns}.json";`).join("\n");
  const all = names.map((ns) => (id(ns) === ns ? ns : `${ns}: ${id(ns)}`)).join(", ");
  return `${imports}\n\n// Written by scripts/i18n.mjs. A file or a text that is missing here is shown in English.\nconst messages = { ${all} };\n\nexport default messages;\n`;
}
