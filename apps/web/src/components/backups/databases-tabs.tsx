"use client";

import { useRouter } from "next/navigation";
import { useT } from "../../i18n/provider";
import { Tabs } from "../tabs-nav";

export const BACKUP_HEALTH_PATH = "/databases/backup-health";

export function DatabasesTabs({ active }: { active: "list" | "health" }) {
  const t = useT();
  const router = useRouter();
  return (
    <Tabs
      label={t("databases.title")}
      active={active}
      onChange={(k) => { if (k !== active) router.push(k === "health" ? BACKUP_HEALTH_PATH : "/databases"); }}
      tabs={[{ key: "list", label: t("databases.title") }, { key: "health", label: t("backupHealth.title") }]}
    />
  );
}
