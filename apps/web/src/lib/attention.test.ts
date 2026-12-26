import { describe, expect, it } from "vitest";
import attention from "../i18n/locales/en/attention.json";
import { attentionHref, attentionText } from "./attention";
import type { AttentionItem, AttentionKind } from "./types";

const item = (kind: AttentionKind, o: Partial<AttentionItem> = {}): AttentionItem => ({ key: `${kind}:x`, kind, id: "x", name: "x", since: null, canAct: true, ...o });
const KINDS = Object.keys(attention.many) as AttentionKind[];

describe("attentionHref", () => {
  it.each([
    ["server_offline", {}, "/servers/x"],
    ["monitor_down", {}, "/monitors/x"],
    ["ping_missed", {}, "/monitors/x"],
    ["deploy_failed", { ref: "d1" }, "/apps/x/deployments/d1"],
    ["restore_test_failed", { ref: "r1" }, "/databases/x/restore-tests/r1"],
    ["restore_test_failed", {}, "/databases/x?tab=backups"],
    ["update_failed", {}, "/settings/update?run=x"],
    ["certificate_error", {}, "/apps/x?section=domains"],
    ["disk_filling", {}, "/servers/x?tab=maintenance#cleanup-card"],
    ["no_backup_schedule", {}, "/databases/x?tab=backups"],
    ["backup_overdue", {}, "/databases/x?tab=backups"],
    ["exposed_service", {}, "/servers/x"],
    ["hub_health", {}, "/settings?tab=instance&section=general#hub-health"],
    ["certificate_expiring", {}, "/apps/x?section=domains"],
    ["app_stopping", { ref: "folders" }, "/apps/x?section=storage"],
  ] as [AttentionKind, Partial<AttentionItem>, string][])("%s %o leads to %s", (kind, o, href) => expect(attentionHref(item(kind, o))).toBe(href));
});

describe("attentionText", () => {
  it("every kind has a sentence, a group title and an action", () => {
    const one = attention.one as Record<string, string>;
    expect(KINDS).toHaveLength(14);
    for (const k of KINDS) {
      expect(attention.action[k], k).toBeTruthy();
      if (k !== "hub_health") expect(one[attentionText(item(k))[0]], k).toBeTruthy(); // the hub's has the warning's own text
    }
  });

  it.each([
    [{ days: 0, usedPct: 99 }, "disk_now"],
    [{ days: 1, usedPct: 88 }, "disk_day"],
    [{ days: 14, usedPct: 60 }, "disk_days"],
    [{ days: 200, usedPct: 92 }, "disk_used"],
    [{ usedPct: 92 }, "disk_used"],
    [{}, "disk_limit"],
  ])("a disk says days only when they are few and known: %o", (o, key) => expect(attentionText(item("disk_filling", o))[0]).toBe(key));

  it("tells a job that failed from one that is silent, and a value over its limit from a check that fails", () => {
    expect(attentionText(item("ping_missed", { outcome: "failed" }))[0]).toBe("ping_failed");
    expect(attentionText(item("ping_missed", { outcome: "silent" }))[0]).toBe("ping_silent");
    expect(attentionText(item("monitor_down", { outcome: "limit" }))[0]).toBe("monitor_limit");
    expect(attentionText(item("update_failed", { outcome: "recovery" }))[0]).toBe("update_recovery");
  });
});
