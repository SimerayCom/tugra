"use client";

import { useParams } from "next/navigation";
import { CampaignById } from "../../../../../../components/migration-run/campaign-by-id";

/** `/import/runs/campaign/<campaign id>`: a campaign's own page. The older `?id=` and `?c=<label>` links still open it (../page.tsx). */
export default function MigrationCampaignByIdPage() {
  return <CampaignById id={String(useParams().id)} />;
}
