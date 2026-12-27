"use client";

import { Suspense } from "react";
import Link from "next/link";
import { useT } from "../../../../i18n/provider";
import { CoolifyMoveChecklist } from "../../../../components/coolify-move-checklist";
import { HelpLink } from "../../../../components/help-link";
import { PageTitle } from "../../../../components/page-header";

export default function MoveOffCoolifyPage() {
  const t = useT();
  return (
    <div style={{ padding: "24px 20px", maxWidth: 900, margin: "0 auto" }}>
      <p style={{ fontSize: 12, margin: "0 0 8px" }}>
        <Link href="/import" className="tg-link">{t("coolifyTakeover.back")}</Link>
      </p>
      <PageTitle title={t("coolifyMove.title")} subtitle={t("coolifyMove.subtitle")} actions={<HelpLink guide="move-off-coolify" />} />
      {/* the checklist reads the query (which server to show) */}
      <Suspense fallback={null}>
        <CoolifyMoveChecklist />
      </Suspense>
    </div>
  );
}
