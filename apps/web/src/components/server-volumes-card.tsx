"use client";

import { useState, type CSSProperties } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Gauge, HardDrive, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { fmtBytes, relativeTime } from "../lib/fleet";
import type { HostVolume } from "../lib/types";
import { useT } from "../i18n/provider";
import { Checkbox } from "./form";
import { Modal } from "./modal";
import { useToast } from "./toast";
import { TypedConfirmField, typedMatches } from "./typed-confirm-field";
import { Badge, Btn, EmptyState, SectionCard, Spinner } from "./ui";

const dim: CSSProperties = { fontSize: 12.5, color: "var(--c-tx3)", lineHeight: 1.5, margin: 0 };
const ANONYMOUS_RE = /^[0-9a-f]{64}$/;

/** The Docker volumes of a server: what uses each one, and the removal of one nothing uses. Writer-level; removing needs the team's owner or admin. */
export function ServerVolumesCard({ id, online }: { id: string; online: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [unusedOnly, setUnusedOnly] = useState(false);
  const [removing, setRemoving] = useState<HostVolume | null>(null);
  const [typed, setTyped] = useState("");
  const list = useQuery({ queryKey: ["serverVolumes", id], queryFn: () => api.getServerVolumes(id), enabled: online, refetchInterval: 30_000 });
  // Only on request: Docker walks every volume to answer.
  const sizes = useQuery({ queryKey: ["serverVolumeSizes", id], queryFn: () => api.getServerVolumeSizes(id), enabled: false, retry: false });
  const close = () => {
    if (remove.isPending) return;
    setRemoving(null);
    setTyped("");
  };
  const remove = useMutation({
    mutationFn: (name: string) => api.removeServerVolume(id, name, name),
    onSuccess: () => {
      toast(t("servers.volumes.removed"), "success");
      setRemoving(null);
      setTyped("");
    },
    onError: (e) => toast((e as Error).message, "error"),
    onSettled: () => qc.invalidateQueries({ queryKey: ["serverVolumes", id] }),
  });
  const all = list.data?.volumes ?? [];
  const unused = all.filter((v) => v.keep === null);
  const rows = unusedOnly ? unused : all;
  const bytes = sizes.data?.sizes;

  return (
    <SectionCard
      title={t("servers.volumes.title")}
      desc={t("servers.volumes.desc")}
      style={{ marginTop: 20 }}
      right={
        all.length > 0 && (
          <Btn variant="ghost" icon={Gauge} loading={sizes.isFetching} disabled={!online || sizes.isFetching} onClick={() => void sizes.refetch()}>
            {t("servers.volumes.measure")}
          </Btn>
        )
      }
    >
      {!online && <p role="note" style={{ ...dim, color: "var(--c-am)" }}>{t("servers.volumes.offline")}</p>}
      {online && list.isLoading && <Spinner />}
      {list.isError && <p role="alert" style={{ ...dim, color: "var(--c-r)" }}>{(list.error as Error).message}</p>}
      {sizes.isError && <p role="alert" style={{ ...dim, color: "var(--c-r)" }}>{t("servers.volumes.measureFailed")}</p>}
      {list.data && all.length === 0 && <EmptyState>{t("servers.volumes.none")}</EmptyState>}
      {all.length > 0 && (
        <>
          <div style={{ display: "flex", gap: "4px 16px", alignItems: "center", flexWrap: "wrap", marginBottom: 4 }}>
            <p data-testid="volumes-count" style={{ ...dim, flex: "1 1 160px" }}>{t("servers.volumes.count", { total: all.length, unused: unused.length })}</p>
            <Checkbox checked={unusedOnly} onChange={setUnusedOnly} label={t("servers.volumes.unusedOnly")} />
          </div>
          {rows.length === 0 && <p style={{ ...dim, padding: "8px 0" }}>{t("servers.volumes.noUnused")}</p>}
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {rows.map((v) => (
              <VolumeRow key={v.name} v={v} bytes={bytes ? (bytes[v.name] ?? null) : undefined} onRemove={list.data?.canRemove && online && !list.isError ? () => setRemoving(v) : undefined} />
            ))}
          </ul>
        </>
      )}

      {removing && (
        <Modal
          onClose={close}
          ariaLabel={t("servers.volumes.removeTitle")}
          zIndex={9000}
          backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "12vh" }}
          cardStyle={{ width: 460, maxWidth: "92vw", background: "var(--c-sb)", padding: 20 }}
        >
          <h2 style={{ fontSize: 15, fontWeight: 700, margin: "0 0 10px" }}>{t("servers.volumes.removeTitle")}</h2>
          <p style={{ fontSize: 13, color: "var(--c-tx2)", margin: "0 0 14px", overflowWrap: "anywhere" }}>
            {removing.device ? t("servers.volumes.removeLink", { device: removing.device }) : t("servers.volumes.removeBody")}
          </p>
          <TypedConfirmField autoFocus mono expected={removing.name} value={typed} onChange={setTyped} label={t("servers.volumes.removeType")} />
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap", marginTop: 14 }}>
            <Btn variant="ghost" disabled={remove.isPending} onClick={close}>{t("servers.cancel")}</Btn>
            <Btn variant="danger" loading={remove.isPending} disabled={!typedMatches(typed, removing.name) || remove.isPending} onClick={() => remove.mutate(removing.name)}>
              {t("servers.volumes.remove")}
            </Btn>
          </div>
        </Modal>
      )}
    </SectionCard>
  );
}

/** `bytes`: undefined = not measured, null = Docker gave no size for it. */
function VolumeRow({ v, bytes, onRemove }: { v: HostVolume; bytes?: number | null; onRemove?: () => void }) {
  const t = useT();
  const href = v.resourceId ? (v.kind === "db" ? `/databases/${v.resourceId}` : `/apps/${v.resourceId}`) : null;
  const facts = [
    v.usedBy.length > 0
      ? t("servers.volumes.usedBy", { names: v.usedBy.map((c) => (c.running ? c.name : t("servers.volumes.stoppedName", { name: c.name }))).join(", ") })
      : v.keep !== null
        ? t(`servers.volumes.keep.${v.keep}`)
        : v.kind === "leftover"
          ? t("servers.volumes.leftover")
          : null,
    v.project && !v.label ? t("servers.volumes.project", { name: v.project }) : null,
    v.device ? t("servers.volumes.linkTo", { device: v.device }) : null,
    v.createdAt ? t("servers.volumes.created", { when: relativeTime(v.createdAt, t) }) : null,
  ].filter(Boolean);
  return (
    <li data-testid={`volume-${v.name}`} style={{ borderTop: "1px solid var(--c-bd)", padding: "10px 0", display: "flex", gap: "6px 12px", alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
      <div style={{ flex: "1 1 240px", minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 13, fontWeight: 500 }}>
          <HardDrive size={15} aria-hidden style={{ flexShrink: 0, opacity: 0.65 }} />
          {v.label && href ? <Link href={href} className="tg-link">{v.label}</Link> : ANONYMOUS_RE.test(v.name) ? t("servers.volumes.anonymous") : <span className="mono" style={{ overflowWrap: "anywhere" }}>{v.name}</span>}
          {v.kind === "system" && <Badge tone="muted">{t("servers.systemBadge")}</Badge>}
          {v.keep === null && <Badge tone="warn">{t("servers.volumes.unused")}</Badge>}
        </div>
        {(v.label || ANONYMOUS_RE.test(v.name)) && <div className="mono" style={{ fontSize: 11, color: "var(--c-tx3)", overflowWrap: "anywhere", marginTop: 2 }}>{v.name}</div>}
        {facts.length > 0 && <p style={{ ...dim, fontSize: 12, overflowWrap: "anywhere", marginTop: 2 }}>{facts.join(" · ")}</p>}
      </div>
      {bytes !== undefined && <span className="mono" style={{ fontSize: 12, color: "var(--c-tx2)" }}>{bytes === null ? t("servers.volumes.noSize") : fmtBytes(bytes)}</span>}
      {onRemove && v.keep === null && (
        <Btn variant="dangerGhost" icon={Trash2} onClick={onRemove} aria-label={t("servers.volumes.removeNamed", { name: v.name })}>{t("servers.volumes.remove")}</Btn>
      )}
    </li>
  );
}
