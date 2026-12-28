"use client";

import { useT } from "../../../../i18n/provider";
import { PageHeader } from "../../../../components/page-header";
import { PlatformFileImport } from "../../../../components/platform-file-import";

export default function PlatformFilePage() {
  const t = useT();
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 900 }}>
      <PageHeader breadcrumb={[{ label: t("import.title"), href: "/import" }, { label: t("platformFile.title") }]} title={t("platformFile.title")}>
        <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" }}>{t("platformFile.subtitle")}</p>
      </PageHeader>
      <PlatformFileImport />
    </div>
  );
}
