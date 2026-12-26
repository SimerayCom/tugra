import type { AttentionItem, AttentionSeverity } from "./types";
import { appSettingHref, updateReviewHref } from "./update-review";

export const SEVERITIES: AttentionSeverity[] = ["down", "failed", "at_risk", "heads_up"];

/** Where a line leads: the place that shows the problem, and where it is put right. */
export function attentionHref(i: AttentionItem): string {
  const id = encodeURIComponent(i.id);
  switch (i.kind) {
    case "server_offline":
    case "exposed_service":
      return `/servers/${id}`;
    case "monitor_down":
    case "ping_missed":
      return `/monitors/${id}`;
    case "deploy_failed":
      return i.ref ? `/apps/${id}/deployments/${encodeURIComponent(i.ref)}` : `/apps/${id}`;
    case "restore_test_failed":
      return i.ref ? `/databases/${id}/restore-tests/${encodeURIComponent(i.ref)}` : `/databases/${id}?tab=backups`;
    case "no_backup_schedule":
    case "backup_overdue":
      return `/databases/${id}?tab=backups`;
    case "update_failed":
      return updateReviewHref(i.id);
    case "certificate_error":
    case "certificate_expiring":
      return `/apps/${id}?section=domains`;
    case "disk_filling":
      return `/servers/${id}?tab=maintenance#cleanup-card`;
    case "hub_health":
      return "/settings?tab=instance&section=general#hub-health";
    case "app_stopping":
      return appSettingHref({ appId: i.id, setting: (i.ref ?? "options") as Parameters<typeof appSettingHref>[0]["setting"] });
  }
}

type Text = [key: string, vars?: Record<string, string | number>];

/** What is wrong, as an `attention.one` text. A hub health line has the text of its warning instead. */
export function attentionText(i: AttentionItem): Text {
  switch (i.kind) {
    case "monitor_down":
      return [i.outcome === "limit" ? "monitor_limit" : "monitor_down"];
    case "ping_missed":
      return [i.outcome === "failed" ? "ping_failed" : "ping_silent"];
    case "update_failed":
      return [i.outcome === "recovery" ? "update_recovery" : "update_failed", { name: i.name }];
    case "exposed_service":
      return i.count === 1 ? ["exposed_service_1"] : ["exposed_service", { n: i.count ?? 0 }];
    case "disk_filling":
      if (i.days === 0) return ["disk_now"];
      if (i.days !== undefined && i.days <= 14) return i.days === 1 ? ["disk_day"] : ["disk_days", { n: i.days }];
      return i.usedPct !== undefined ? ["disk_used", { pct: i.usedPct }] : ["disk_limit"];
    case "certificate_expiring":
      return i.days === 0 ? ["certificate_now"] : i.days === 1 ? ["certificate_day"] : ["certificate_days", { n: i.days ?? 0 }];
    default:
      return [i.kind];
  }
}

