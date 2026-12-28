"use client";

import Link from "next/link";
import { useT } from "../../../i18n/provider";
import { ImportWizard } from "../../../components/import-wizard";
import { HelpLink } from "../../../components/help-link";
import { useMoveOffVisible } from "../../../hooks/useMoveOffVisible";
import { TeamCampaignReportList } from "../../../components/campaign-report-list";
import { PageTitle } from "../../../components/page-header";

export default function ImportPage() {
  const t = useT();
  const coolify = useMoveOffVisible(); // the wizard links the guide of whichever source is picked
  return (
    <div style={{ padding: "24px 20px", maxWidth: 1100, margin: "0 auto" }}>
      <PageTitle title={t("import.title")} subtitle={t("import.subtitle")} actions={coolify && <HelpLink guide="move-from-coolify" />} />
      {coolify && (
        <p data-testid="move-off-link" style={{ fontSize: 13, margin: "0 0 16px" }}>
          <Link href="/import/move-off-coolify" className="tg-link">{t("coolifyMove.title")}</Link> - {t("coolifyMove.navHint")}
        </p>
      )}
      <ImportWizard />
      <div style={{ marginTop: 20 }}>
        <TeamCampaignReportList />
      </div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "16px 0 0" }}>
        <Link href="/import/file">{t("platformFile.title")}</Link> - {t("platformFile.linkHint")}
      </p>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "8px 0 0" }}>
        <Link href="/import/coolify-host">{t("coolifyTakeover.title")}</Link> - {t("coolifyTakeover.linkHint")}
      </p>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "8px 0 0" }}>
        <Link href="/import/beszel">{t("beszelImport.title")}</Link> - {t("beszelImport.linkHint")}
      </p>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "8px 0 0" }}>
        <Link href="/migrations/objects">{t("objectMigration.title")}</Link> - {t("objectMigration.migrateObjectsHint")}
      </p>
    </div>
  );
}
