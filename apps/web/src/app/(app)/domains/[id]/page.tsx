"use client";

import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { DomainCheck } from "../../../../components/domain-check";
import { ErrorState } from "../../../../components/error-state";
import { HelpLink } from "../../../../components/help-link";
import { PageHeader } from "../../../../components/page-header";
import { SkeletonTable } from "../../../../components/skeleton";
import { useT } from "../../../../i18n/provider";
import { api } from "../../../../lib/api";
import { domainCheckHref } from "../../../../lib/domain-check";

export default function DomainCheckPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const host = useSearchParams().get("host") ?? undefined;
  const router = useRouter();
  const app = useQuery({ queryKey: ["app", id], queryFn: () => api.getApp(id) });
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 820 }}>
      <PageHeader breadcrumb={[{ label: t("domains.title"), href: "/domains" }, { label: app.data?.name ?? "", href: `/apps/${id}` }, { label: t("domains.check.crumb") }]} title={t("domains.check.title")} actions={<HelpLink guide="domains-and-cloudflare" />} />
      {app.isError ? (
        <ErrorState onRetry={() => void app.refetch()} />
      ) : !app.data ? (
        <SkeletonTable />
      ) : (
        <DomainCheck app={app.data} hostname={host} onHostname={(h) => router.replace(domainCheckHref(id, h))} />
      )}
    </div>
  );
}
