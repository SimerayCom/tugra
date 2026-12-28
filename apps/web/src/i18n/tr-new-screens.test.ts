import { describe, expect, it } from "vitest";
import enAppErrors from "./locales/en/appErrors.json";
import enAttention from "./locales/en/attention.json";
import enBackupHealth from "./locales/en/backupHealth.json";
import enInstanceUpdate from "./locales/en/instanceUpdate.json";
import enProgressRun from "./locales/en/progressRun.json";
import enRestoreTests from "./locales/en/restoreTests.json";
import enScreenStates from "./locales/en/screenStates.json";
import enTestRuns from "./locales/en/testRuns.json";
import trAppErrors from "./locales/tr/appErrors.json";
import trAttention from "./locales/tr/attention.json";
import trBackupHealth from "./locales/tr/backupHealth.json";
import trInstanceUpdate from "./locales/tr/instanceUpdate.json";
import trProgressRun from "./locales/tr/progressRun.json";
import trRestoreTests from "./locales/tr/restoreTests.json";
import trScreenStates from "./locales/tr/screenStates.json";
import trTestRuns from "./locales/tr/testRuns.json";

type Tree = { [k: string]: string | Tree };
const flat = (t: Tree, at = ""): [string, string][] => Object.entries(t).flatMap(([k, v]) => (typeof v === "string" ? [[at + k, v] as [string, string]] : flat(v, `${at}${k}.`)));
const holes = (s: string) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort();

// what a screen says in Turkish has to say all of it: the panel falls back to English word by word, which reads as a mix
describe.each([
  ["appErrors", enAppErrors, trAppErrors],
  ["attention", enAttention, trAttention],
  ["backupHealth", enBackupHealth, trBackupHealth],
  ["progressRun", enProgressRun, trProgressRun],
  ["restoreTests", enRestoreTests, trRestoreTests],
  ["instanceUpdate", enInstanceUpdate, trInstanceUpdate],
  ["screenStates", enScreenStates, trScreenStates],
  ["testRuns", enTestRuns, trTestRuns],
] as [string, Tree, Tree][])("the Turkish texts of %s", (_, en, tr) => {
  const enText = new Map(flat(en));
  const trText = new Map(flat(tr));
  it("holds the same texts as English, none empty", () => {
    expect([...trText.keys()].sort()).toEqual([...enText.keys()].sort());
    expect([...trText].filter(([, v]) => !v.trim())).toEqual([]);
  });
  it("fills in the same values", () => {
    expect([...trText].filter(([k, v]) => holes(v).join() !== holes(enText.get(k) ?? "").join())).toEqual([]);
  });
});
