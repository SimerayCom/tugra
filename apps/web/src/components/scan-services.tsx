"use client";

import { useState, type CSSProperties } from "react";
import { Box, ChevronRight, Database, FileCode, Globe, LayoutDashboard, Terminal, Wrench, type LucideIcon } from "lucide-react";
import { useT } from "../i18n/provider";
import { TemplateLogo } from "../lib/template-icons";
import type { ScanService } from "../lib/types";
import { Badge } from "./ui";

/** Cards of a scan: one per row on a phone, never more than three on a wide screen. */
export const scanGrid: CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, max(250px, calc((100% - 16px) / 3))), 1fr))", gap: 8, alignItems: "start" };

export const scanCard = (stopped: boolean): CSSProperties => ({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "6px 8px",
  minWidth: 0,
  padding: "10px 12px",
  border: `1px solid ${stopped ? "color-mix(in srgb, var(--c-r) 45%, var(--c-bd))" : "var(--c-bd)"}`,
  borderRadius: "var(--r2)",
  fontSize: 13,
});

/** systemd unit → the file in /icons. A unit with no vendored logo gets the plain glyph of its kind. */
const UNIT_LOGO: Record<string, string> = {
  nginx: "nginx", apache2: "apache", httpd: "apache", caddy: "caddy", traefik: "traefik", haproxy: "haproxy", lighttpd: "lighttpd",
  mysql: "mysql", mysqld: "mysql", mariadb: "mariadb", postgresql: "postgresql", redis: "redis", "redis-server": "redis",
  valkey: "valkey", "valkey-server": "valkey", mongod: "mongodb", "clickhouse-server": "clickhouse", elasticsearch: "elasticsearch",
  "rabbitmq-server": "rabbitmq", docker: "docker", tailscaled: "tailscale", fail2ban: "fail2ban", cpanel: "cpanel", "sw-cp-server": "plesk",
  directadmin: "directadmin", meilisearch: "meilisearch", minio: "minio",
};

const PHP_FPM = /^php(\d+(?:\.\d+)?)?-fpm$/;

export function unitLogo(unit: string): string | null {
  if (PHP_FPM.test(unit)) return "php";
  if (unit.startsWith("pm2-")) return "pm2";
  const base = unit.split("@")[0];
  return Object.prototype.hasOwnProperty.call(UNIT_LOGO, base) ? UNIT_LOGO[base] : null;
}

const KIND_ICON: Record<ScanService["kind"], LucideIcon> = { web: Globe, php: FileCode, database: Database, runtime: Terminal, panel: LayoutDashboard, tool: Wrench, app: Box };

export interface ServiceEntry {
  key: string;
  /** Set for the PHP-FPM versions grouped into one card: "7.1-8.5". Empty when none says a version. */
  phpRange?: string;
  members: ScanService[];
}

const stoppedFirst = (a: ScanService, b: ScanService) => Number(a.running !== false) - Number(b.running !== false);

/** One entry per service, two or more PHP-FPM units as one; an entry with something stopped comes first. */
export function serviceEntries(services: ScanService[]): ServiceEntry[] {
  const php = services.filter((s) => PHP_FPM.test(s.unit));
  const grouped = php.length > 1;
  const entries: ServiceEntry[] = services.filter((s) => !grouped || !PHP_FPM.test(s.unit)).map((s) => ({ key: s.unit, members: [s] }));
  if (grouped) {
    const versions = [...new Set(php.flatMap((s) => PHP_FPM.exec(s.unit)?.[1] ?? []))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    const phpRange = versions.length > 1 ? `${versions[0]}-${versions[versions.length - 1]}` : (versions[0] ?? "");
    const byVersion = [...php].sort((a, b) => stoppedFirst(a, b) || a.unit.localeCompare(b.unit, "en", { numeric: true }));
    entries.push({ key: "php-fpm", phpRange, members: byVersion });
  }
  const rank = (e: ServiceEntry) => (e.members.some((m) => m.running === false) ? 0 : 1);
  return entries.sort((a, b) => rank(a) - rank(b));
}

function ServiceState({ s }: { s: ScanService }) {
  const t = useT();
  if (s.running === undefined) return s.enabled ? <Badge>{t("servers.serverScan.serviceEnabled")}</Badge> : null;
  return <Badge tone={s.running ? "ok" : "danger"}>{t(s.running ? "servers.serverScan.serviceRunning" : "servers.serverScan.serviceStopped")}</Badge>;
}

function ServiceIcon({ unit, kind }: { unit: string; kind: ScanService["kind"] }) {
  const logo = unitLogo(unit);
  const Glyph = KIND_ICON[kind] ?? Box;
  return (
    <span aria-hidden style={{ width: 20, height: 20, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      {logo ? <TemplateLogo logo={logo} slug={logo} name={unit} size={20} /> : <Glyph size={16} style={{ color: "var(--c-tx3)" }} />}
    </span>
  );
}

const nameStyle: CSSProperties = { fontWeight: 600, minWidth: 0, overflowWrap: "anywhere", flex: "1 1 auto" };

function PhpGroup({ entry }: { entry: ServiceEntry }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const running = entry.members.filter((m) => m.running === true).length;
  const stopped = entry.members.filter((m) => m.running === false).length;
  const total = entry.members.length;
  return (
    <li style={scanCard(stopped > 0)}>
      <button
        type="button"
        className="tg-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 8px", width: "100%", minHeight: 32, padding: 0, border: 0, background: "transparent", color: "var(--c-tx)", font: "inherit", textAlign: "left", cursor: "pointer" }}
      >
        <ServiceIcon unit="php-fpm" kind="php" />
        <span style={nameStyle}>
          {entry.phpRange ? `PHP-FPM ${entry.phpRange}` : "PHP-FPM"} <span style={{ color: "var(--c-tx3)", fontWeight: 500 }}>{t("servers.serverScan.countTimes", { n: total })}</span>
        </span>
        {stopped > 0 && <Badge tone="danger">{stopped === total ? t("servers.serverScan.serviceStopped") : t("servers.serverScan.serviceStoppedCount", { n: stopped })}</Badge>}
        {running > 0 && <Badge tone="ok">{running === total ? t("servers.serverScan.serviceRunning") : t("servers.serverScan.serviceRunningCount", { n: running })}</Badge>}
        {running === 0 && stopped === 0 && entry.members.some((m) => m.enabled) && <Badge>{t("servers.serverScan.serviceEnabled")}</Badge>}
        <ChevronRight size={14} aria-hidden style={{ flexShrink: 0, color: "var(--c-tx3)", transform: open ? "rotate(90deg)" : "none" }} />
      </button>
      {open && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, width: "100%" }}>
          {entry.members.map((m) => (
            <li key={m.unit} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", padding: "6px 0", borderTop: "1px solid var(--c-bd)" }}>
              <span className="mono" style={nameStyle}>{m.unit}</span>
              <ServiceState s={m} />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** The host's services as cards. */
export function ScanServices({ services }: { services: ScanService[] }) {
  const t = useT();
  return (
    <ul aria-label={t("servers.serverScan.services")} style={scanGrid}>
      {serviceEntries(services).map((e) => {
        if (e.phpRange !== undefined) return <PhpGroup key={e.key} entry={e} />;
        const s = e.members[0];
        return (
          <li key={e.key} style={scanCard(s.running === false)}>
            <ServiceIcon unit={s.unit} kind={s.kind} />
            <span className="mono" style={nameStyle}>{s.unit}</span>
            {s.kind === "app" && <Badge tone="lapis">{t("servers.serverScan.serviceApp")}</Badge>}
            <ServiceState s={s} />
          </li>
        );
      })}
    </ul>
  );
}
