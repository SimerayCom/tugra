"use client";

import { useQuery } from "@tanstack/react-query";
import { Binary, CircuitBoard, Clock, Cog, Cpu, MemoryStick, Microchip, Monitor, Radio } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { agentVersionState } from "../lib/agent-version";
import { providerName } from "../lib/costs";
import { formatUptime, fmtBytesStr } from "../lib/fleet";
import type { ServerView } from "../lib/types";
import { osOf, providerIcon } from "./host-icons";
import { Badge, Card } from "./ui";

/** The processor family of an agent's architecture name. Technical names, not copy. */
export function archFamily(arch: string | null | undefined): "x86" | "ARM" | null {
  const a = arch?.trim().toLowerCase() ?? "";
  if (/^(amd64|x86_64|x86-64|x64|x86|386|i[3-6]86)$/.test(a)) return "x86";
  if (/^(arm|aarch64)/.test(a)) return "ARM";
  return null;
}

const tile: CSSProperties = { width: 30, height: 30, borderRadius: 8, background: "var(--c-tile)", color: "var(--c-tx2)", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 };

function Fact({ id, icon, label, children }: { id: string; icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div data-testid={`fact-${id}`} style={{ position: "relative", paddingLeft: 40, minHeight: 30, minWidth: 0 }}>
      {/* A list of terms may hold only the term and its value: the icon sits in the term. */}
      <dt style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 3 }}>
        <span aria-hidden style={{ ...tile, position: "absolute", left: 0, top: 0 }}>{icon}</span>
        {label}
      </dt>
      <dd style={{ margin: 0, fontSize: 14, fontWeight: 600, display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, overflowWrap: "anywhere" }}>{children}</dd>
    </div>
  );
}

/** What the server is: operating system, hardware and agent, one icon per row. Nothing until the agent has reported something. */
export function ServerFacts({ server }: { server: ServerView }) {
  const t = useT();
  // The version agents should be on, as on the server list: the newest published release, else the hub's own.
  const { data: version } = useQuery({ queryKey: ["instanceVersion"], queryFn: () => api.getInstanceVersion(), staleTime: 5 * 60_000, retry: false });
  if (!(server.os || server.arch || server.cpuCores || server.agentVersion)) return null;
  const target = version ? (version.latest ?? version.current) : null;
  const state = agentVersionState(server.agentVersion, target);
  const os = osOf(server.os);
  const family = archFamily(server.arch);
  const ArchIcon = family === "x86" ? Microchip : family === "ARM" ? CircuitBoard : Binary;
  const Provider = providerIcon(server.runsOn);
  const size = 16;

  return (
    <Card style={{ padding: 16 }}>
      <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 180px), 1fr))", gap: "16px 20px" }}>
        <Fact id="os" icon={os ? <os.icon size={size} title="" /> : <Monitor size={size} />} label={t("servers.os")}>
          {os ? [os.name, server.osVersion].filter(Boolean).join(" ") : "—"}
        </Fact>
        {server.runsOn && (
          <Fact id="runs-on" icon={<Provider size={size} title="" />} label={t("servers.runsOn")}>
            {providerName(server.runsOn) ?? "—"}
          </Fact>
        )}
        <Fact id="arch" icon={<ArchIcon size={size} />} label={t("servers.arch")}>
          {server.arch ?? "—"}
          {family && <Badge tone="lapis">{family}</Badge>}
        </Fact>
        <Fact id="kernel" icon={<Cog size={size} />} label={t("servers.kernel")}>{server.kernel ?? "—"}</Fact>
        <Fact id="agent" icon={<Radio size={size} />} label={t("servers.agentVersion")}>
          {server.agentVersion ?? "—"}
          {state !== "unknown" && (
            <span tabIndex={0} data-tip={state === "outdated" ? t("servers.agentOutdated", { from: server.agentVersion!, to: target! }) : t("servers.agentCurrent")} style={{ display: "inline-flex" }}>
              <Badge tone={state === "outdated" ? "warn" : "ok"}>{t(state === "outdated" ? "servers.factOutdated" : "servers.factUpToDate")}</Badge>
            </span>
          )}
        </Fact>
        <Fact id="cpu" icon={<Cpu size={size} />} label={t("servers.cpuCores")}>{server.cpuCores != null ? String(server.cpuCores) : "—"}</Fact>
        <Fact id="ram" icon={<MemoryStick size={size} />} label={t("servers.ramTotal")}>{fmtBytesStr(server.memTotalBytes)}</Fact>
        <Fact id="uptime" icon={<Clock size={size} />} label={t("servers.uptime")}>{formatUptime(server.uptimeSeconds)}</Fact>
      </dl>
    </Card>
  );
}
