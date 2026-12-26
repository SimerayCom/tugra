import { describe, expect, it } from "vitest";
import en from "../i18n/locales/en/progressRun.json";
import { runKindName, runResult } from "./fleet-run";
import type { FleetJobItem } from "./types";

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${Object.values(vars).join(",")}` : key);
const item = (state: FleetJobItem["state"], result?: unknown): FleetJobItem<unknown> => ({ serverId: "a", state, result });

describe("fleet run words", () => {
  it("has a name for each kind the hub starts, and keeps the word of one it does not know", () => {
    for (const kind of ["patch-check", "patch-apply", "server-scan", "cleanup"]) {
      expect(runKindName(t, kind)).toBe(`progressRun.kind_${kind}`);
      expect(en).toHaveProperty(`kind_${kind}`);
    }
    expect(runKindName(t, "new-kind")).toBe("new-kind");
  });

  it("says what a cleanup freed, and why a run failed with the end of a long reason", () => {
    expect(runResult(t, "cleanup", item("done", { reclaimed: "2GB" }))).toEqual({ text: "servers.cleanOk 2GB", tone: "ok" });
    expect(runResult(t, "cleanup", item("done", { reclaimed: "0B" }))?.text).toBe("servers.cleanOkNothing");
    const failed = runResult(t, "cleanup", item("failed", { error: `${"x".repeat(600)}no space left` }));
    expect(failed).toMatchObject({ tone: "bad" });
    expect(failed?.detail).toHaveLength(500);
    expect(failed?.detail).toMatch(/no space left$/);
    expect(runResult(t, "patch-apply", item("done", {}))).toBeNull();
    expect(runResult(t, "cleanup", item("running"))).toBeNull();
  });
});
