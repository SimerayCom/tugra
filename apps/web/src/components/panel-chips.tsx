"use client";

import { useT } from "../i18n/provider";
import { TemplateLogo } from "../lib/template-icons";
import type { ServerView } from "../lib/types";

/** The other panels that manage things on a server (Coolify, CloudPanel...), by logo and name. Nothing when Tugra is the only one. */
export function PanelChips({ panels }: { panels: ServerView["panels"] }) {
  const t = useT();
  if (!panels?.length) return null;
  return (
    <ul aria-label={t("servers.panelsAlso")} style={{ display: "inline-flex", flexWrap: "wrap", gap: 4, listStyle: "none", margin: 0, padding: 0 }}>
      {panels.map((p) => (
        <li key={p.id} title={t("servers.panelAlso", { name: p.name })} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "1px 7px 1px 4px", borderRadius: 6, background: "var(--c-el)", color: "var(--c-tx2)", fontSize: 11, fontWeight: 500, lineHeight: "18px", whiteSpace: "nowrap" }}>
          <span aria-hidden style={{ display: "inline-flex" }}><TemplateLogo slug={p.logo ?? p.id} name={p.name} size={14} monogram={!p.logo} /></span>
          {p.name}
        </li>
      ))}
    </ul>
  );
}
