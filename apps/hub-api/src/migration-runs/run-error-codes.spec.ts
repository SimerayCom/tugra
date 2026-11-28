import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Guard: every refusal code the run and campaign endpoints can throw has a sentence on the web (`ERROR_CODE_KEY` in the web's
 * migration-run lib, and its entry in the English locale), so no raw `step-not-waiting-approval` ever reaches the owner in a toast.
 * The codes are the string literals of the service's `conflict(..)` / `bad(..)` / `unprocessable(..)` helpers and of the Nest exceptions
 * the run and campaign sources throw with a code (`new ConflictException("x")`, `{ message: "x" }`).
 */
const SOURCES = [
  join(__dirname, "core/migration-runs.service.ts"),
  join(__dirname, "migration-runs.controller.ts"),
  join(__dirname, "../migration-campaigns/migration-campaigns.service.ts"),
  join(__dirname, "../migration-campaigns/campaign-advancer.service.ts"),
  join(__dirname, "../migration-campaigns/migration-campaigns.controller.ts"),
];
const WEB_LIB = join(__dirname, "../../../web/src/lib/migration-run.ts");
const LOCALE = join(__dirname, "../../../web/src/i18n/locales/en/migrationRun.json");
const CODE = /^[a-z][a-z0-9-]+$/;
// a refusal that is not a code the owner can meet: a role check speaks for itself in English
const NOT_CODES = new Set(["insufficient role for this team"]);

function thrownCodes(): string[] {
  const out = new Set<string>();
  const patterns = [/\b(?:conflict|bad|unprocessable)\("([^"]+)"\)/g, /new (?:Conflict|BadRequest|UnprocessableEntity|Forbidden|NotFound)Exception\("([^"]+)"\)/g, /message: "([^"]+)"/g];
  for (const f of SOURCES) {
    const src = readFileSync(f, "utf8");
    for (const re of patterns) for (const m of src.matchAll(re)) if (CODE.test(m[1]) && !NOT_CODES.has(m[1])) out.add(m[1]);
  }
  return [...out].sort();
}

describe("every refusal of the run and campaign endpoints is worded on the web", () => {
  const lib = readFileSync(WEB_LIB, "utf8");
  const block = lib.slice(lib.indexOf("export const ERROR_CODE_KEY"), lib.indexOf("};", lib.indexOf("export const ERROR_CODE_KEY")));
  const mapped = new Map([...block.matchAll(/"([a-z0-9-]+)": "(migrationRun\.errors\.[a-z0-9-]+)"/g)].map((m) => [m[1], m[2]]));
  const errors = (JSON.parse(readFileSync(LOCALE, "utf8")) as { errors: Record<string, string> }).errors;

  it("finds the codes it guards", () => {
    expect(thrownCodes()).toEqual(expect.arrayContaining(["step-not-waiting-approval", "run-not-open", "campaign-server-open", "run-not-recreatable"]));
  });

  it.each(thrownCodes())("%s has a sentence", (code) => {
    expect(mapped.get(code)).toBeDefined();
    const key = (mapped.get(code) as string).replace("migrationRun.errors.", "");
    expect(typeof errors[key]).toBe("string");
  });
});
