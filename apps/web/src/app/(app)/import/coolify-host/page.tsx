"use client";

import Link from "next/link";
import { useT } from "../../../../i18n/provider";
import { CoolifyTakeover } from "../../../../components/coolify-takeover";
import { PageTitle } from "../../../../components/page-header";

export default function CoolifyHostPage() {
  const t = useT();
  return (
    <div style={{ padding: "24px 20px", maxWidth: 1100, margin: "0 auto" }}>
      <p style={{ fontSize: 12, margin: "0 0 8px" }}>
        <Link href="/import">{t("coolifyTakeover.back")}</Link>
      </p>
      <PageTitle title={t("coolifyTakeover.title")} subtitle={t("coolifyTakeover.subtitle")} />
      <CoolifyTakeover />
    </div>
  );
}
