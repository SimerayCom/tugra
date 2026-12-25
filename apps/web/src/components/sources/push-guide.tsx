"use client";

import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, RefreshCw, X } from "lucide-react";
import { useT } from "../../i18n/provider";
import { Btn } from "../ui";
import { IconBtn } from "../icon-btn";
import { TextInput } from "../form";

/** What the hub sends back (409 github_app_no_push_event) so the guide can link to the exact pages on GitHub. */
export type PushGuideInfo = { settingsUrl: string | null; permissionsUrl: string | null; webhookUrl: string };

const isGithubUrl = (u: string | null): u is string => !!u && u.startsWith("https://github.com/");

/** Reads the guide's links out of a failed enable-webhook call; null when the failure is anything else. */
export function pushGuideFromError(e: unknown): PushGuideInfo | null {
  const err = e as { code?: string; data?: Record<string, unknown> };
  if (err?.code !== "github_app_no_push_event") return null;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return { settingsUrl: str(err.data?.settingsUrl), permissionsUrl: str(err.data?.permissionsUrl), webhookUrl: str(err.data?.webhookUrl) ?? "" };
}

/** Inline (no modal) walk-through for an App that does not send push events: GitHub only lets the App's owner switch
 *  that on, so we show exactly where to click, then re-ask the hub. */
export function PushGuide({ info, checking, stillMissing, onCheck, onClose }: { info: PushGuideInfo; checking: boolean; stillMissing: boolean; onCheck: () => void; onClose: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  // "Copied" goes back to "Copy" on its own; leaving the page first cancels that.
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(h);
  }, [copied]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(info.webhookUrl); setCopied(true); } catch { /* clipboard unavailable */ }
  };
  const link = (href: string | null, label: string) =>
    isGithubUrl(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--c-accent, inherit)", textDecoration: "underline", overflowWrap: "anywhere" }}>
        {label}<ExternalLink size={12} aria-hidden />
      </a>
    ) : null;

  return (
    <section aria-label={t("sources.guideTitle")} style={{ display: "flex", flexDirection: "column", gap: 10, padding: 12, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", background: "var(--c-el)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{t("sources.guideTitle")}</div>
          <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("sources.guideLead")}</div>
        </div>
        <IconBtn label={t("sources.guideClose")} onClick={onClose}><X size={14} /></IconBtn>
      </div>

      <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 10, fontSize: 13 }}>
        <li>
          <div>{t("sources.guideStep1")}</div>
          {link(info.settingsUrl, t("sources.guideOpenSettings"))}
        </li>
        <li>
          <div>{t("sources.guideStep2")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
            <TextInput mono readOnly value={info.webhookUrl} aria-label={t("sources.webhookUrl")} onFocus={(e) => e.currentTarget.select()} style={{ flex: 1, minWidth: 0 }} />
            <IconBtn label={copied ? t("sources.copied") : t("sources.copy")} onClick={copy}>{copied ? <Check size={15} /> : <Copy size={15} />}</IconBtn>
          </div>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 4 }}>{t("sources.guideSecretNote")}</div>
        </li>
        <li>
          <div>{t("sources.guideStep3")}</div>
          {link(info.permissionsUrl, t("sources.guideOpenPermissions"))}
        </li>
        <li>{t("sources.guideStep4")}</li>
      </ol>

      {stillMissing && <div role="status" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("sources.guideStillMissing")}</div>}

      <div>
        <Btn variant="primary" icon={RefreshCw} loading={checking} onClick={onCheck}>{t("sources.guideCheck")}</Btn>
      </div>
    </section>
  );
}
