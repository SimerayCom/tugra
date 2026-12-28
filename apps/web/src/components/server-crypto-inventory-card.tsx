"use client";

import { useState, type CSSProperties } from "react";
import { Search } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import type { CryptoInventory } from "../lib/types";
import { Badge, Btn, SectionCard } from "./ui";

export const CRYPTO_INVENTORY_QUERY_KEY = (id: string) => ["server-crypto-inventory", id] as const;

type Line = CryptoInventory["lines"][number];
const text: CSSProperties = { fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55, margin: "0 0 10px" };
const dim: CSSProperties = { fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5, margin: "10px 0 0" };

/** Which algorithms a server relies on and whether they are post-quantum. It only looks, and only when asked: reading starts a short helper on the server. */
export function ServerCryptoInventoryCard({ id, canWrite, online = true }: { id: string; canWrite: boolean; online?: boolean }) {
  const t = useT();
  const [asked, setAsked] = useState(false);
  const q = useQuery({
    queryKey: CRYPTO_INVENTORY_QUERY_KEY(id),
    queryFn: () => api.getServerCryptoInventory(id),
    enabled: asked && canWrite,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const v = q.data;

  if (!canWrite) return null;
  return (
    <SectionCard id="server-crypto-inventory" title={t("servers.crypto.title")} desc={t("servers.crypto.desc")} style={{ marginTop: 20 }}>
      {!v && (
        <Btn variant="ghost" icon={Search} loading={q.isFetching} disabled={!online} onClick={() => (asked ? void q.refetch() : setAsked(true))}>
          {t("servers.crypto.show")}
        </Btn>
      )}
      {!online && <p role="note" style={{ ...dim, margin: "8px 0 0" }}>{t("servers.crypto.offline")}</p>}
      {v && (
        <>
          {!v.sshd && <p style={text}>{t("servers.crypto.noSshd")}</p>}
          <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {v.lines.map((l, i) => <Row key={`${l.item} ${i}`} line={l} />)}
          </ul>
          {v.proxyCertificates === "none" && <p style={dim}>{t("servers.crypto.noCertificates")}</p>}
          {v.proxyCertificates === "unreadable" && <p style={dim}>{t("servers.crypto.certificatesUnreadable")}</p>}
          <p style={dim}>{t("servers.crypto.symmetric")}</p>
        </>
      )}
      {q.error && <p role="alert" style={{ fontSize: 12, color: "var(--c-r)", lineHeight: 1.5, margin: "10px 0 0", overflowWrap: "anywhere" }}>{(q.error as Error).message}</p>}
    </SectionCard>
  );
}

function Row({ line }: { line: Line }) {
  const t = useT();
  return (
    <li style={{ borderTop: "1px solid var(--c-bd)", padding: "9px 0" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{t(`servers.crypto.item.${line.item}`)}</span>
        <Badge tone={line.status === "pq_hybrid" ? "ok" : "muted"}>{t(`servers.crypto.status.${line.status}`)}</Badge>
      </div>
      {line.names.length > 0 && (
        <div style={{ fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.6, overflowWrap: "anywhere" }}>
          <span className="mono">{line.names.join(", ")}</span>
          {line.bits !== null && ` · ${t("servers.crypto.bits", { bits: line.bits })}`}
          {line.count !== null && ` · ${t("servers.crypto.certificates", { count: line.count })}`}
        </div>
      )}
    </li>
  );
}
