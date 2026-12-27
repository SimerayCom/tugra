"use client";

import Link from "next/link";
import { useT } from "../../../../i18n/provider";
import { BeszelImport } from "../../../../components/beszel-import";
import { PageTitle } from "../../../../components/page-header";

export default function BeszelImportPage() {
  const t = useT();
  return (
    <div style={{ padding: "24px 20px", maxWidth: 1100, margin: "0 auto" }}>
      <p style={{ fontSize: 12, margin: "0 0 8px" }}>
        <Link href="/import">{t("beszelImport.back")}</Link>
      </p>
      <PageTitle title={t("beszelImport.title")} subtitle={t("beszelImport.subtitle")} />
      <BeszelImport />
    </div>
  );
}
