import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import texts from "./locales/en/appErrors.json";

/** The words of a list the hub exports, read from its source so that a new one cannot be forgotten here. */
const words = (file: string, name: string): string[] => {
  const source = readFileSync(path.resolve(__dirname, "../../../hub-api/src/errors", file), "utf8");
  return [...source.split(`export const ${name} = [`)[1].split("]")[0].matchAll(/"([A-Za-z_]+)"/g)].map((m) => m[1]);
};

describe("errors i18n coverage", () => {
  it.each([
    ["core/sample.ts", "KINDS", "kind"],
    ["core/sample.ts", "CONTEXT", "context"],
    ["core/state.ts", "STATUSES", "show"],
    ["core/state.ts", "STATUSES", "now"],
    ["ledger.ts", "SOURCE_STATES", "state"],
    ["connector.ts", "CONNECTOR_ERRORS", "failure"],
    ["connector.ts", "CONNECTOR_ERRORS", "fix"],
  ] as const)("every word of %s %s has a text in %s", (file, list, group) => {
    const all = words(file, list);
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((w) => !(texts[group] as Record<string, string>)[w])).toEqual([]);
  });
  it("every reason of an alert has its texts", () => {
    const all = words("alerts/alerts.ts", "REASONS");
    expect(all.length).toBeGreaterThan(0);
    for (const group of [texts.alerts.on, texts.alerts.told]) expect(Object.keys(group).sort()).toEqual([...all].sort());
  });
});
