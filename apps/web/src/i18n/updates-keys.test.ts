import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import settings from "./locales/en/settings.json";

const card = readFileSync(path.resolve(__dirname, "../app/(app)/settings/updates-card.tsx"), "utf8");
const dict = settings as Record<string, unknown>;

describe("D-UPD update-card i18n coverage", () => {
  it("every settings.* key referenced by updates-card.tsx exists in settings.json", () => {
    const used = [...card.matchAll(/["'`]settings\.([A-Za-z0-9_]+)["'`]/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(10);
    for (const k of used) expect(typeof dict[k], k).toBe("string");
  });

  it("the new channel/check keys exist, are used, and keep their placeholders", () => {
    const keys: Record<string, string | null> = {
      channelAuto: "{channel}",
      channelAutoHint: null,
      updateAutoHint: null,
      updateLastChecked: "{when}",
      updateLastCheckFailed: "{reason}",
      updateChecksDisabled: null,
      updateChecksEvery: "{minutes}",
    };
    for (const [k, ph] of Object.entries(keys)) {
      expect(typeof dict[k], k).toBe("string");
      expect(card, k).toContain(`settings.${k}`);
      if (ph) expect(dict[k] as string, k).toContain(ph);
    }
  });
});

describe("update helper refresh strings", () => {
  const codes = [
    "checks_disabled",
    "no_local_agent",
    "agent_offline",
    "no_capability",
    "probe_failed",
    "update_in_progress",
    "no_digest",
    "pull_failed",
    "version_mismatch",
    "no_updater_container",
    "no_checkout_path",
    "helper_start_failed",
    "helper_failed",
    "recreate_not_applied",
    "not_running",
    "recovery_required",
    "half_update",
    "stack_mismatch",
    "refresh_running",
    "lock_busy",
    "waiting_for_old_updater",
    "agent_error",
  ];
  it("every reason code the hub can send (and the unknown fallback) has an English sentence, and the card knows the same codes", () => {
    for (const c of [...codes, "unknown"]) expect(typeof dict[`updaterReason_${c}`], c).toBe("string");
    for (const c of codes) expect(card, c).toContain(`"${c}"`);
  });

  it("every apply status the hub can answer maps to a sentence (the new `updater-not-ready` included)", () => {
    const hook = readFileSync(path.resolve(__dirname, "../hooks/useUpdateStream.ts"), "utf8");
    expect(hook).toContain('"updater-not-ready": "settings.updateUpdaterNotReady"');
    expect(typeof dict["updateUpdaterNotReady"]).toBe("string");
  });

  it("the card's own keys exist, the failure copy no longer sends the owner to install.sh, and nothing shows a percentage", () => {
    for (const k of ["updaterRefreshBtn", "updaterStepPreparing", "updaterStepRestarting", "updaterAttemptsRetry", "updaterAttemptsGaveUp", "updaterDetail", "updaterFailed"]) expect(typeof dict[k], k).toBe("string");
    expect(JSON.stringify(Object.entries(dict).filter(([k]) => k.startsWith("updater")))).not.toContain("install.sh");
    expect(JSON.stringify(Object.entries(dict).filter(([k]) => k.startsWith("updater")))).not.toMatch(/%/);
  });
});
