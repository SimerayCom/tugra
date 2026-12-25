import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import testRuns from "./locales/en/testRuns.json";

/** The words of a list the hub exports, read from its source so that a new one cannot be forgotten here. */
const DTO = readFileSync(path.resolve(__dirname, "../../../hub-api/src/test-runs/dto.ts"), "utf8");
const words = (name: string): string[] => [...DTO.split(`export const ${name} = [`)[1].split("]")[0].matchAll(/"([A-Za-z_]+)"/g)].map((m) => m[1]);

describe("test runs i18n coverage", () => {
  it.each([["RUN_STATES", "state"], ["RUN_RESULTS", "result"], ["WAIT_REASONS", "reason"], ["WAIT_REASONS", "waitedFor"], ["TEST_OS", "os"], ["END_REASONS", "reason"]] as const)("every %s of the hub has a text", (list, group) => {
    const all = words(list);
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((w) => !(testRuns[group] as Record<string, string>)[w])).toEqual([]);
  });
});
