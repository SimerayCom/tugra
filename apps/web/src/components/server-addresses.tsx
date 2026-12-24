"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Network } from "lucide-react";
import type { CSSProperties } from "react";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { addressRows, ipSourceKey } from "../lib/server-addresses";
import type { ServerView } from "../lib/types";
import { Btn } from "./ui";

const familyBadge = (family: 4 | 6): CSSProperties => {
  const color = family === 6 ? "var(--c-a)" : "var(--c-lapis)";
  return { fontSize: "var(--fs-xs)", fontWeight: 700, padding: "1px 7px", borderRadius: 6, color, background: `color-mix(in srgb, ${color} 15%, transparent)`, whiteSpace: "nowrap" };
};

/** The server's main IP with where it came from, or an honest "unknown". */
export function MainIp({ server }: { server: Pick<ServerView, "publicIp" | "publicIpv6" | "ipSource"> & Partial<Pick<ServerView, "ipv6Source">> }) {
  const t = useT();
  const ip = server.publicIp ?? server.publicIpv6;
  if (!ip) {
    return (
      <span>
        {t("servers.ipUnknown")}
        <span style={{ display: "block", fontSize: 11, fontWeight: 400, color: "var(--c-tx3)" }}>{t("servers.ipUnknownHint")}</span>
      </span>
    );
  }
  const source = server.publicIp ? server.ipSource : (server.ipv6Source ?? server.ipSource);
  return (
    <span>
      {ip}
      <span style={{ display: "block", fontSize: 11, fontWeight: 400, color: "var(--c-tx3)" }}>{t(ipSourceKey(source))}</span>
    </span>
  );
}

/**
 * Every address the host reports (IPv4 and IPv6, interfaces and cloud metadata), behind "More". A public address that
 * is not the main one can be made the main one (pinned for its family) — the way to choose among several / floating IPs.
 */
export function ServerAddresses({ server }: { server: ServerView }) {
  const t = useT();
  const qc = useQueryClient();
  const rows = addressRows(server);
  const pin = useMutation({
    mutationFn: (ip: string) => api.setServerNetwork(server.id, ip.includes(":") ? { publicIpv6: ip } : { publicIp: ip }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["server", server.id] }),
  });
  // A pinned main address goes back to automatic detection (that family only) when the pin is cleared.
  const unpin = useMutation({
    mutationFn: (family: 4 | 6) => api.setServerNetwork(server.id, family === 6 ? { publicIpv6: null } : { publicIp: null }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["server", server.id] }),
  });
  const pinError = pin.error ?? unpin.error;
  if (rows.length === 0) return null;
  return (
    <details style={{ margin: "-8px 0 20px", fontSize: 13 }}>
      <summary style={{ cursor: "pointer", minHeight: 44, display: "flex", alignItems: "center", gap: 8, color: "var(--c-tx2)" }}>
        <Network size={15} aria-hidden style={{ flexShrink: 0 }} />
        {t("servers.allIps", { n: rows.length })}
      </summary>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
        {rows.map((r) => (
          <li
            key={r.ip}
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "6px 0", borderTop: "1px solid var(--c-bd)", minHeight: 44 }}
          >
            <code className="mono" style={{ fontSize: 13, wordBreak: "break-all" }}>{r.ip}</code>
            <span data-family={r.family} style={familyBadge(r.family)}>{t(r.family === 6 ? "servers.ipv6" : "servers.ipv4")}</span>
            <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>
              {t(r.kind === "public" ? "servers.ipPublic" : "servers.ipPrivate")}
              {r.main && r.source ? ` · ${t(ipSourceKey(r.source))}` : ""}
            </span>
            {r.main ? (
              <>
                <span style={{ fontSize: 11, color: "var(--c-g)" }}>{t("servers.ipMain")}</span>
                {server.canWrite && r.source === "manual" && (
                  <Btn
                    variant="ghost"
                    style={{ minHeight: 44 }}
                    onClick={() => unpin.mutate(r.family)}
                    loading={unpin.isPending && unpin.variables === r.family}
                    disabled={unpin.isPending}
                  >
                    {t("servers.ipUseAutomatic")}
                  </Btn>
                )}
              </>
            ) : (
              server.canWrite &&
              r.kind === "public" && (
                <Btn
                  variant="ghost"
                  style={{ minHeight: 44 }}
                  onClick={() => pin.mutate(r.ip)}
                  loading={pin.isPending && pin.variables === r.ip}
                  disabled={pin.isPending}
                >
                  {t("servers.ipUseAsMain")}
                </Btn>
              )
            )}
          </li>
        ))}
      </ul>
      {(pin.isError || unpin.isError) && (
        <div role="alert" style={{ color: "var(--c-r)", fontSize: 12 }}>
          {pinError instanceof Error ? pinError.message : t("servers.ipPinFailed")}
        </div>
      )}
    </details>
  );
}
