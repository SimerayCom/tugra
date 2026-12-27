"use client";

import Link from "next/link";
import { useT } from "../../i18n/provider";
import { Badge, Card } from "../ui";
import { relativeTime } from "../../lib/fleet";
import { dailyTime, errorKey, latestBackupBuckets, statusKey, utcStamp } from "../../lib/object-backup";
import type { ObkPolicyView } from "../../lib/types";
import { BucketResults } from "./bucket-results";

const badgeTone = (s: ObkPolicyView["lastStatus"]): "ok" | "warn" | "danger" | "muted" | "run" => (s === "SUCCESS" ? "ok" : s === "FAILED" ? "danger" : s === "PARTIAL" ? "warn" : s === "RUNNING" ? "run" : "muted");

/** "Every day at 01:00 UTC" for a plain daily cron, else the raw cron. */
export function scheduleText(t: (k: string, v?: Record<string, string | number>) => string, cron: string): string {
  const time = dailyTime(cron);
  return time ? t("objectBackups.schedule.nightly", { time }) : t("objectBackups.schedule.cron", { cron });
}

/** One policy in the list: source, destination, schedule, speed, last run, and the per-bucket verification of the latest run. */
export function PolicyCard({ p }: { p: ObkPolicyView }) {
  const t = useT();
  const buckets = latestBackupBuckets(p);
  return (
    <Card style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <Link href={`/destinations/object-backups/${p.id}`} style={{ fontWeight: 700, fontSize: 15, color: "inherit", textDecoration: "none" }}>
          {p.name}
        </Link>
        <Badge tone={badgeTone(p.lastStatus)}>{t(statusKey(p.lastStatus))}</Badge>
        {!p.enabled && <Badge tone="muted">{t("objectBackups.list.disabled")}</Badge>}
        <Link href={`/destinations/object-backups/${p.id}`} className="tg-link" style={{ marginLeft: "auto", fontSize: 12 }}>
          {t("objectBackups.list.open")}
        </Link>
      </div>
      <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8, margin: 0, fontSize: 12 }}>
        <Item label={t("objectBackups.list.source")} value={[p.appName, p.serverName].filter(Boolean).join(" · ") || "-"} />
        <Item label={t("objectBackups.list.buckets", { n: p.buckets.length })} value={p.buckets.length ? p.buckets.join(", ") : t("objectBackups.list.allBuckets")} mono />
        <Item label={t("objectBackups.list.destination")} value={p.destinationName ?? "-"} />
        <Item label={t("objectBackups.list.target")} value={`${p.targetBucket}/${p.targetPrefix}`} mono />
        <Item label={t("objectBackups.list.schedule")} value={scheduleText(t, p.cron)} />
        <Item label={t("objectBackups.list.speed")} value={t("objectBackups.speed", { n: p.uploadLimitMiBps })} />
        <Item label={t("objectBackups.list.lastRun")} value={p.lastRunAt ? relativeTime(p.lastRunAt, t) : t("objectBackups.list.never")} />
        {p.nextRun && <Item label={t("objectBackups.list.nextRun")} value={utcStamp(p.nextRun)} />}
      </dl>
      {p.latestRun?.error && (
        <div role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>
          {(() => {
            const e = errorKey(p.latestRun.error);
            return t(e.key, e.vars);
          })()}
        </div>
      )}
      <BucketResults buckets={buckets} />
    </Card>
  );
}

function Item({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div style={{ minWidth: 0 }}>
      <dt style={{ color: "var(--c-tx3)", fontSize: 12 }}>{label}</dt>
      <dd className={mono ? "mono" : undefined} style={{ margin: 0, color: "var(--c-tx)", wordBreak: "break-all" }}>
        {value}
      </dd>
    </div>
  );
}
