import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Guard: every `takeover_*` refusal the in-place takeover endpoints throw has a sentence in the web's English locale
 * (`coolifyInPlace.error.*`), so the standalone takeover panel never shows a raw code.
 */
const DIR = __dirname;
const LOCALE = join(__dirname, "../../../web/src/i18n/locales/en/coolifyInPlace.json");

function thrownCodes(): string[] {
  const out = new Set<string>();
  const patterns = [/\b(?:unprocessable|conflict|bad)\("(takeover_[a-z_]+)"/g, /new \w+Exception\("(takeover_[a-z_]+)"\)/g, /message: "(takeover_[a-z_]+)"/g];
  for (const f of readdirSync(DIR).filter((x) => x.endsWith(".ts") && !x.endsWith(".spec.ts"))) {
    const src = readFileSync(join(DIR, f), "utf8");
    for (const re of patterns) for (const m of src.matchAll(re)) out.add(m[1]);
  }
  return [...out].sort();
}

describe("every takeover refusal is worded on the web", () => {
  const errors = (JSON.parse(readFileSync(LOCALE, "utf8")) as { error: Record<string, string> }).error;

  it("finds the codes it guards", () => {
    expect(thrownCodes()).toEqual(expect.arrayContaining(["takeover_server_busy", "takeover_source_changed", "takeover_db_spec", "takeover_carry"]));
  });

  it.each(thrownCodes())("%s has a sentence", (code) => {
    expect(typeof errors[code]).toBe("string");
  });
});
