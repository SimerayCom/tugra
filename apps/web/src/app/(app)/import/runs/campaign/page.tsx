"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { CampaignReport } from "../../../../../components/migration-run/campaign-report";
import { CampaignById } from "../../../../../components/migration-run/campaign-by-id";
import { Spinner } from "../../../../../components/ui";

/** The older `/import/runs/campaign?id=<campaign id>` links (the page is now `campaign/<id>`), and `?c=<label>` from before ids existed, still open the same report. */
function CampaignReportPage() {
  const params = useSearchParams();
  const id = params.get("id") ?? "";
  if (id) return <CampaignById id={id} />;
  return <CampaignReport campaign={params.get("c") ?? ""} />;
}

export default function MigrationCampaignPage() {
  return (
    <Suspense fallback={<div style={{ padding: "var(--page-pad)" }}><Spinner /></div>}>
      <CampaignReportPage />
    </Suspense>
  );
}
