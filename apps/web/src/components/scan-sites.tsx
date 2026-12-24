"use client";

import { useState, type CSSProperties } from "react";
import type { ScanSite } from "../lib/types";
import { useT } from "../i18n/provider";
import { TemplateLogo } from "../lib/template-icons";
import { TextInput } from "./form";
import { Badge, Btn } from "./ui";

const FIRST = 24;
const dim: CSSProperties = { color: "var(--c-tx3)", fontSize: 12 };

/** What a site is built with: one group per PHP version, then apps behind the web server, static sites and the rest. */
export const siteGroup = (s: ScanSite): string => (s.kind === "php" ? `php ${s.php ?? ""}`.trim() : s.kind);

/** Newest PHP first ("8.10" after "8.9"), a PHP site of unknown version after the known ones. */
export function siteGroups(sites: ScanSite[]): { id: string; count: number }[] {
  const n = new Map<string, number>();
  for (const s of sites) n.set(siteGroup(s), (n.get(siteGroup(s)) ?? 0) + 1);
  const rank = (id: string) => (id.startsWith("php") ? 0 : ["proxy", "static", "other"].indexOf(id) + 1);
  return [...n].map(([id, count]) => ({ id, count })).sort((a, b) => rank(a.id) - rank(b.id) || b.id.localeCompare(a.id, "en", { numeric: true }));
}

/** The first name a browser can open, a domain before an address: not nginx's catch-all "_", a wildcard or a pattern. */
function openable(s: ScanSite): string | undefined {
  const names = s.names.filter((n) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(n));
  return names.find((n) => !/^[\d.]+$/.test(n)) ?? names[0];
}

/** The websites a scan found, as cards: what each is built with, filtered by that or by name. */
export function ScanSites({ sites }: { sites: ScanSite[] }) {
  const t = useT();
  const [picked, setPicked] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const groups = siteGroups(sites);
  const group = groups.some((g) => g.id === picked) ? picked : null; // a rescan may have dropped the group
  const label = (id: string) =>
    id.startsWith("php")
      ? id === "php" ? t("servers.serverScan.sitePhp") : t("servers.serverScan.sitePhpVer", { v: id.slice(4) })
      : t(`servers.serverScan.${id === "proxy" ? "siteProxy" : id === "static" ? "siteStatic" : "siteOther"}`);
  const searchable = sites.length > 8 || q !== ""; // a search stays visible (and clearable) when the list gets short
  const words = q.trim().toLowerCase();
  const found = sites.filter((s) => (!group || siteGroup(s) === group) && (!words || s.names.some((n) => n.toLowerCase().includes(words))));
  const shown = all ? found : found.slice(0, FIRST);
  return (
    <>
      {(groups.length > 1 || searchable) && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, margin: "4px 0 8px" }}>
          {groups.length > 1 && groups.map((g) => (
            <button
              key={g.id}
              type="button"
              className="tg-btn"
              aria-pressed={group === g.id}
              onClick={() => setPicked(group === g.id ? null : g.id)}
              style={{ minHeight: 32, padding: "2px 10px", borderRadius: 999, border: `1px solid ${group === g.id ? "var(--c-a)" : "var(--c-bd)"}`, background: group === g.id ? "var(--c-ad)" : "var(--c-el)", color: "var(--c-tx)", fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}
            >
              {label(g.id)} <span style={{ color: "var(--c-tx3)", fontWeight: 500 }}>{g.count}</span>
            </button>
          ))}
          {searchable && (
            <span style={{ flex: "1 1 180px", maxWidth: 280 }}>
              <TextInput type="search" value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("servers.serverScan.siteSearch")} placeholder={t("servers.serverScan.siteSearch")} />
            </span>
          )}
        </div>
      )}
      <ul aria-label={t("servers.serverScan.sites")} style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 250px), 1fr))", gap: 8 }}>
        {shown.map((s) => {
          const host = openable(s);
          const logo = s.kind === "php" ? "php" : s.server;
          const name = host ?? s.names[0];
          const more = s.names.filter((n) => n !== name);
          return (
            <li key={`${s.server} ${s.names.join(" ")}`} style={{ display: "flex", gap: 10, minWidth: 0, padding: "10px 12px", border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", fontSize: 13 }}>
              <span aria-hidden style={{ flexShrink: 0, width: 22, height: 22 }}><TemplateLogo logo={logo} slug={logo} name={logo} size={22} /></span>
              <span style={{ minWidth: 0, flex: 1 }}>
                <span style={{ display: "block", fontWeight: 600, overflowWrap: "anywhere" }}>
                  {host ? <a href={`${s.ssl ? "https" : "http"}://${host}`} target="_blank" rel="noopener noreferrer" style={{ color: "inherit" }}>{name}</a> : name}
                </span>
                {more.length > 0 && <span style={{ ...dim, display: "block", overflowWrap: "anywhere" }}>{more.slice(0, 3).join(", ")}{more.length > 3 && ` ${t("servers.serverScan.siteMore", { n: more.length - 3 })}`}</span>}
                <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 5 }}>
                  <Badge>{s.kind === "proxy" && s.port ? t("servers.serverScan.siteProxyPort", { port: s.port }) : label(siteGroup(s))}</Badge>
                  {s.ssl && <Badge tone="ok">{t("servers.serverScan.siteSsl")}</Badge>}
                  <span style={dim}>{s.panel === "cloudpanel" ? "CloudPanel" : s.server === "nginx" ? "nginx" : "Apache"}</span>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
      {found.length === 0 && <p role="status" style={{ ...dim, margin: "8px 0 0" }}>{t("servers.serverScan.siteNone")}</p>}
      {found.length > shown.length && (
        <div style={{ marginTop: 8 }}><Btn variant="ghost" onClick={() => setAll(true)}>{t("servers.serverScan.siteAll", { n: found.length })}</Btn></div>
      )}
    </>
  );
}
