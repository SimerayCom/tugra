"use client";

import { useEffect, useState } from "react";
import { Heart, X } from "lucide-react";
import { useT } from "../i18n/provider";
import { useIsPro } from "../hooks/useIsPro";
import { SPONSOR_URL } from "../lib/help-links";
import { claimSponsorThanks, dismissSponsorThanks } from "../lib/sponsor";

/**
 * One thank-you line under a move or takeover that finished well: once per browser, dismissible, never on a licensed instance.
 * `subject` names the finished run, so the note stays with that run until it is closed and never appears on another.
 */
export function SponsorThanks({ subject }: { subject: string }) {
  const t = useT();
  const { ready, isPro } = useIsPro();
  const community = ready && !isPro;
  const [shownFor, setShownFor] = useState<string | null>(null);
  useEffect(() => {
    if (community) setShownFor(claimSponsorThanks(subject) ? subject : null);
  }, [community, subject]);
  if (!community || shownFor !== subject) return null;
  return (
    <div role="note" data-testid="sponsor-thanks" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "4px 4px 4px 12px" }}>
      <Heart size={15} color="var(--c-a)" aria-hidden style={{ flexShrink: 0 }} />
      <p style={{ flex: "1 1 200px", minWidth: 0, margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" }}>{t("nav.sponsorThanks")}</p>
      <a href={SPONSOR_URL} target="_blank" rel="noopener noreferrer" className="tg-link" style={{ minHeight: 44, display: "inline-flex", alignItems: "center", fontSize: 13, fontWeight: 600 }}>
        {t("nav.sponsor")}
      </a>
      <button
        type="button"
        aria-label={t("nav.sponsorThanksDismiss")}
        title={t("nav.sponsorThanksDismiss")}
        onClick={() => {
          dismissSponsorThanks();
          setShownFor(null);
        }}
        style={{ width: 44, height: 44, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", border: "none", color: "var(--c-tx3)", cursor: "pointer" }}
      >
        <X size={15} aria-hidden />
      </button>
    </div>
  );
}
