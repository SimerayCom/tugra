"use client";

import { useT } from "../../i18n/provider";
import { appSettingHref } from "../../lib/update-review";
import type { UpdateAffectedApps } from "../../lib/types";
import { ProblemRow, SeverityMark } from "../status-parts";
import { LinkBtn, SectionCard } from "../ui";

/** The apps a release refuses at their next deploy, by name, and the ones that could not be judged. Never "none" while some are unread. */
export function AffectedAppsCard({ apps }: { apps: UpdateAffectedApps }) {
  const t = useT();
  const { stopping, unread } = apps;
  return (
    <SectionCard title={stopping.length ? t("instanceUpdate.apps.titleN", { n: stopping.length }) : t("instanceUpdate.apps.title")}>
      {stopping.length > 0 ? (
        <>
          <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("instanceUpdate.apps.lead")}</p>
          <ul className="tg-phone-cards" aria-label={t("instanceUpdate.apps.title")} style={{ margin: 0, padding: 0 }}>
            {stopping.map((a) => (
              <ProblemRow
                key={a.appId}
                severity="warn"
                label={t(a.already ? "instanceUpdate.apps.already" : "instanceUpdate.apps.label")}
                name={t("instanceUpdate.apps.on", { app: a.name, server: a.server })}
                action={<LinkBtn variant="ghost" href={appSettingHref(a)}>{t("instanceUpdate.apps.open")}</LinkBtn>}
              >
                {a.reason}
                {a.fix && <> {t("instanceUpdate.apps.fix", { fix: a.fix })}</>}
              </ProblemRow>
            ))}
          </ul>
        </>
      ) : (
        unread.length === 0 && apps.more === 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", alignItems: "center", fontSize: 13 }}>
            <SeverityMark severity="ok" label={t("instanceUpdate.apps.none")} />
            <span style={{ color: "var(--c-tx3)" }}>{t("instanceUpdate.apps.noneOf", { n: apps.total })}</span>
          </div>
        )
      )}
      {unread.length > 0 && (
        <div style={{ marginTop: stopping.length ? 16 : 0 }}>
          <strong style={{ fontSize: 13 }}>{t("instanceUpdate.apps.unreadTitle", { n: unread.length })}</strong>
          <p style={{ margin: "4px 0 12px", fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("instanceUpdate.apps.unreadLead")}</p>
          <ul className="tg-phone-cards" aria-label={t("instanceUpdate.apps.unreadTitle", { n: unread.length })} style={{ margin: 0, padding: 0 }}>
            {unread.map((a) => (
              <ProblemRow key={a.appId} severity="unknown" label={t("instanceUpdate.apps.unreadLabel")} name={t("instanceUpdate.apps.on", { app: a.name, server: a.server })}>
                {t(`instanceUpdate.apps.why.${a.why}`)}
              </ProblemRow>
            ))}
          </ul>
        </div>
      )}
      {apps.more > 0 && <p style={{ margin: "12px 0 0", fontSize: 13, color: "var(--c-tx2)" }}>{t("instanceUpdate.apps.more", { n: apps.more })}</p>}
    </SectionCard>
  );
}
