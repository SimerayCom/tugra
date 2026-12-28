"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { useT } from "../i18n/provider";
import type { NodeDrainEffect, NodeDrainPreview } from "../lib/types";
import { OpProgress } from "./progress-view";
import { Btn, Working } from "./ui";
import { useToast } from "./toast";
import { CheckInput } from "@/components/native-controls";

/** What needs a decision first, then what goes on by itself. */
const ORDER: NodeDrainEffect[] = ["starts_empty", "waits", "stops", "moves", "global"];
const COLOR: Record<NodeDrainEffect, string> = { starts_empty: "var(--c-r)", waits: "var(--c-am)", stops: "var(--c-am)", moves: "var(--c-g)", global: "var(--c-tx3)" };
/** The hub answers these with the list as it is now. */
const LIST_AGAIN = new Set(["preview_changed", "confirmation_required", "impact_not_acknowledged", "data_not_pinned"]);

/** Shown under a node: what draining it, or removing it from the cluster, does to each service; then the one button that does it. */
export function NodeDrainPanel({ clusterId, serverId, name, action, onClose, onDone }: {
  clusterId: string;
  serverId: string;
  name: string;
  action: "drain" | "remove";
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const key = ["node-drain", clusterId, serverId];
  // Always asked again when the panel opens: a list from minutes ago is not what the person confirms.
  const { data: preview, error, isFetching, refetch } = useQuery({ queryKey: key, queryFn: () => api.previewNodeDrain(clusterId, serverId), gcTime: 0, staleTime: Infinity, retry: false, refetchOnWindowFocus: false });
  const [accepted, setAccepted] = useState<string | null>(null); // the confirm value of the list that was accepted
  const go = useMutation({
    mutationFn: async (p: NodeDrainPreview): Promise<boolean> => {
      const answer = { confirm: p.confirm, acknowledgeImpact: accepted === p.confirm };
      if (action === "drain") return (await api.drainNode(clusterId, serverId, answer)).clean;
      await api.leaveSwarmNode(clusterId, serverId, answer);
      return true;
    },
    onSuccess: (clean) => {
      toast(t(action === "remove" ? "clusters.removeNodeDone" : clean ? "clusters.drainDone" : "clusters.drainSlow", { name }), "success");
      onDone();
    },
    onError: (e) => {
      if (e instanceof ApiError && LIST_AGAIN.has(e.code ?? "") && e.data?.preview) qc.setQueryData(key, e.data.preview);
    },
  });

  const changed = go.error instanceof ApiError && go.error.code === "preview_changed";
  const needsYes = !!preview && preview.needsAcknowledgement[action === "drain" ? "drain" : "remove"];
  const ready = !!preview && !isFetching && !preview.blocked && (!needsYes || accepted === preview.confirm);
  const groups = preview ? ORDER.map((effect) => ({ effect, services: preview.services.filter((s) => s.effect === effect) })).filter((g) => g.services.length > 0) : [];

  return (
    <section aria-label={t(action === "drain" ? "clusters.drainTitle" : "clusters.removeTitle", { name })} style={{ flexBasis: "100%", minWidth: 0, borderTop: "1px solid var(--c-bd)", paddingTop: 10, marginTop: 4, display: "flex", flexDirection: "column", gap: 10, fontSize: 13 }}>
      <div>
        <div style={{ fontWeight: 600 }}>{t(action === "drain" ? "clusters.drainTitle" : "clusters.removeTitle", { name })}</div>
        <div style={{ color: "var(--c-tx2)", marginTop: 2 }}>{t(action === "drain" ? "clusters.drainIntro" : "clusters.removeIntro")}</div>
      </div>

      {isFetching && !preview && <Working text={t("clusters.drainLoading")} />}
      {error && !isFetching && <div role="alert" style={{ color: "var(--c-r)" }}>{error instanceof Error ? error.message : t("clusters.drainLoadFailed")}</div>}

      {preview && groups.length === 0 && <div style={{ color: "var(--c-tx2)" }}>{t("clusters.drainNothing")}</div>}
      {groups.map(({ effect, services }) => (
        <div key={effect}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 6, fontWeight: 600 }}>
            <span aria-hidden style={{ width: 8, height: 8, borderRadius: 999, background: COLOR[effect], flexShrink: 0 }} />
            {t(`clusters.drainEffect_${effect}`)}
          </div>
          <div style={{ color: "var(--c-tx3)", fontSize: 12, margin: "2px 0 4px 14px" }}>{t(`clusters.drainEffectHint_${effect}`)}</div>
          <ul style={{ margin: 0, paddingLeft: 30 }}>
            {services.map((s) => (
              <li key={s.id} style={{ overflowWrap: "anywhere" }}>
                {s.app ? <Link href={`/apps/${s.app.id}`} style={{ color: "var(--c-tx)", textDecoration: "underline" }}>{s.app.name}</Link> : s.ingress ? t("clusters.drainIngress") : s.name}
              </li>
            ))}
          </ul>
        </div>
      ))}

      {preview && action === "remove" && preview.dataApps.length > 0 && (
        <div>
          <div style={{ fontWeight: 600 }}>{t("clusters.removeDataTitle")}</div>
          <div style={{ color: "var(--c-tx3)", fontSize: 12, margin: "2px 0 4px" }}>{t("clusters.removeDataHint")}</div>
          <ul style={{ margin: 0, paddingLeft: 30 }}>
            {preview.dataApps.map((a) => (
              <li key={a.id} style={{ overflowWrap: "anywhere" }}><Link href={`/apps/${a.id}`} style={{ color: "var(--c-tx)", textDecoration: "underline" }}>{a.name}</Link></li>
            ))}
          </ul>
        </div>
      )}

      {preview?.blocked && <div role="alert" style={{ color: "var(--c-r)" }}>{t("clusters.drainBlocked")}</div>}
      {changed && <div role="alert" style={{ color: "var(--c-am)" }}>{t("clusters.drainChanged")}</div>}
      {go.error && !changed && !preview?.blocked && <div role="alert" style={{ color: "var(--c-r)" }}>{go.error instanceof Error ? go.error.message : t(action === "drain" ? "clusters.drainFailed" : "clusters.removeNodeFailed")}</div>}
      {preview && needsYes && !preview.blocked && (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer" }}>
          <CheckInput checked={accepted === preview.confirm} disabled={go.isPending} onChange={(e) => setAccepted(e.target.checked ? preview.confirm : null)} style={{ marginTop: 3 }} />
          <span>{t(action === "drain" ? "clusters.drainAccept" : "clusters.removeAccept")}</span>
        </label>
      )}
      {go.isPending && <OpProgress title={t("clusters.drainWorking")} since={go.submittedAt} />}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {preview && !preview.blocked ? (
          <Btn variant={action === "remove" ? "danger" : "primary"} disabled={!ready} loading={go.isPending} onClick={() => go.mutate(preview)}>
            {t(action === "drain" ? "clusters.drainNode" : "clusters.removeNode")}
          </Btn>
        ) : (
          <Btn loading={isFetching} onClick={() => { go.reset(); void refetch(); }}>{t("clusters.drainCheckAgain")}</Btn>
        )}
        <Btn variant="ghost" disabled={go.isPending} onClick={onClose}>{t("common.cancel")}</Btn>
      </div>
    </section>
  );
}
