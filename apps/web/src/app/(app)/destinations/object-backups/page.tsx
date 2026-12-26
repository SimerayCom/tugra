"use client";

import { useQuery } from "@tanstack/react-query";
import { HardDriveUpload } from "lucide-react";
import { api } from "../../../../lib/api";
import { useT } from "../../../../i18n/provider";
import { Card, EmptyState, LinkBtn, Spinner } from "../../../../components/ui";
import { ErrorState } from "../../../../components/error-state";
import { PageHeader } from "../../../../components/page-header";
import { PolicyCard } from "../../../../components/object-backups/policy-card";
import { isRunning } from "../../../../lib/object-backup";
import type { ObkPolicyView } from "../../../../lib/types";
import { useCan } from "../../../../hooks/useCan";

export default function ObjectBackupsPage() {
  const t = useT();
  const canAdd = useCan("backups");
  const { data = [], isLoading, isError, refetch } = useQuery({
    queryKey: ["object-backups"],
    queryFn: () => api.listObjectBackups(),
    refetchInterval: (q) => ((q.state.data as ObkPolicyView[] | undefined)?.some((p) => isRunning(p)) ? 4000 : false),
  });
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 980 }}>
      <PageHeader breadcrumb={[{ label: t("destinations.title"), href: "/destinations" }, { label: t("objectBackups.title") }]} title={t("objectBackups.title")} actions={canAdd && <LinkBtn href="/destinations/object-backups/new">{t("objectBackups.new")}</LinkBtn>} />
      <p style={{ fontSize: 13, color: "var(--c-tx3)", margin: "-8px 0 18px", maxWidth: 720, lineHeight: 1.5 }}>{t("objectBackups.subtitle")}</p>
      {isError && data.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <Spinner />
      ) : data.length === 0 ? (
        <Card>
          <EmptyState icon={HardDriveUpload} title={t("objectBackups.title")} action={canAdd && <LinkBtn href="/destinations/object-backups/new">{t("objectBackups.new")}</LinkBtn>}>
            {canAdd ? t("objectBackups.list.empty") : t("screenStates.readOnly")}
          </EmptyState>
        </Card>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {data.map((p) => (
            <PolicyCard key={p.id} p={p} />
          ))}
        </div>
      )}
    </div>
  );
}
