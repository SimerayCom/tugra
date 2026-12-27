"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { useT } from "../i18n/provider";
import { Btn, SectionCard } from "./ui";
import { PlacementPicker } from "./placement-picker";
import type { Placement } from "../lib/types";

const field: React.CSSProperties = {
  padding: "6px 9px",
  background: "var(--c-el)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  color: "var(--c-tx)",
  fontSize: 12,
  fontFamily: "var(--font-mono, monospace)",
};

const clampReplicas = (n: number) => Math.max(1, Math.min(100, Math.floor(n) || 1));

/**
 * Node-aware replica picker + live replica panel for deploying an app as a Docker Swarm service.
 * Beyond selecting a target cluster and replica count it shows the selected cluster's node health
 * (so the operator can size replicas), warns when replicas exceed online nodes, and — once the app
 * is actually deployed to that cluster — polls a live task table (slot/node/state) every 5s. A manager
 * that can't be reached degrades to an "unavailable" hint rather than erroring.
 */
export function ClusterDeployCard({
  id,
  teamId,
  clusterId,
  replicas,
  placement,
  volumes,
  constraintServerId,
}: {
  id: string;
  teamId: string;
  clusterId: string | null;
  replicas: number | null;
  placement: Placement;
  volumes: { name: string; path: string }[];
  constraintServerId: string | null;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { data: clusters = [] } = useQuery({ queryKey: ["clusters"], queryFn: () => api.listClusters() });
  // Only a formed swarm (ACTIVE/DEGRADED) in this team can host swarm services.
  const swarmClusters = clusters.filter((c) => c.teamId === teamId && (c.swarmStatus === "ACTIVE" || c.swarmStatus === "DEGRADED"));
  const [cluster, setCluster] = useState(clusterId ?? "");
  const [reps, setReps] = useState(replicas ?? 1);
  // A stateful app (named volumes) is hard-pinned to one node and locked to a single replica.
  const hasVolumes = volumes.length > 0;
  // Only show the "pinned to <node>" banner for the SAVED cluster (constraintServerId belongs to it); an
  // unsaved dropdown switch would otherwise render the old cluster's node (or a raw id). Mirrors `live` below.
  const pinnedHere = cluster !== "" && cluster === clusterId && !!constraintServerId;
  const save = useMutation({
    mutationFn: (accepted: { acknowledgeDataLeftBehind?: boolean; acknowledgeServiceMayRun?: boolean }) =>
      api.setAppClusterConfig(id, {
        clusterId: cluster || null,
        replicas: cluster ? (hasVolumes ? 1 : clampReplicas(reps)) : null,
        ...accepted,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
  });

  // The hub refuses a choice that would start the app without its data; going on takes a second, explicit press.
  const leftBehind = save.error instanceof ApiError && save.error.code === "data_left_behind" ? save.error : null;
  const dataServer = typeof leftBehind?.data?.server === "string" ? leftBehind.data.server : null;
  const mayRun = save.error instanceof ApiError && save.error.code === "service_not_removed";
  const pick = (value: string) => {
    setCluster(value);
    if (save.isError) save.reset(); // the answer was about the other choice
  };

  // Node health for the SELECTED cluster (DB-cheap) — helps size replicas before saving.
  const { data: detail } = useQuery({ queryKey: ["cluster", cluster], queryFn: () => api.getCluster(cluster), enabled: !!cluster });
  const onlineNodes = detail?.health.nodes.online ?? 0;
  const totalNodes = detail?.health.nodes.total ?? 0;
  const overCapacity = !!cluster && !!detail && onlineNodes > 0 && clampReplicas(reps) > onlineNodes;

  // Live replica status — only when the app is ALREADY deployed to the currently-selected cluster (an
  // unsaved new selection has no service yet). Polls every 5s; a manager error degrades to "unavailable".
  const live = cluster !== "" && cluster === clusterId;
  const { data: status } = useQuery({
    queryKey: ["cluster-status", id],
    queryFn: () => api.getAppClusterStatus(id),
    enabled: live,
    refetchInterval: live ? 5000 : false,
  });

  return (
    <SectionCard title={t("apps.clusterDeploy")} desc={t("apps.clusterDeployDesc")}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select
          style={{ ...field, flex: "1 1 200px", minWidth: 160, maxWidth: 260 }}
          value={cluster}
          onChange={(e) => pick(e.target.value)}
          aria-label={t("apps.clusterTarget")}
        >
          <option value="">{t("apps.clusterNone")}</option>
          {swarmClusters.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        {cluster && !hasVolumes && (
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button type="button" aria-label={t("apps.replicasDecrease")} onClick={() => setReps((r) => clampReplicas(r - 1))} style={{ ...field, cursor: "pointer", width: 32 }}>−</button>
            <input
              type="number"
              min={1}
              max={100}
              value={reps}
              onChange={(e) => setReps(clampReplicas(parseInt(e.target.value, 10)))}
              aria-label={t("apps.replicas")}
              style={{ ...field, width: 64, textAlign: "center" }}
            />
            <button type="button" aria-label={t("apps.replicasIncrease")} onClick={() => setReps((r) => clampReplicas(r + 1))} style={{ ...field, cursor: "pointer", width: 32 }}>+</button>
          </div>
        )}
        {cluster && hasVolumes && <span style={{ ...field, color: "var(--c-tx3)" }}>{t("apps.clusterReplicasPinned")}</span>}
        <Btn onClick={() => save.mutate({})} disabled={save.isPending}>{t("apps.save")}</Btn>
      </div>

      {cluster && detail && (
        <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ color: onlineNodes > 0 ? "var(--c-g)" : "var(--c-r)" }}>● {t("apps.clusterNodes", { online: onlineNodes, total: totalNodes })}</span>
          {detail.servers.length > 0 && <span>{t("apps.clusterMembers", { names: detail.servers.map((s) => s.name).join(", ") })}</span>}
        </div>
      )}
      {overCapacity && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 6 }}>{t("apps.clusterCapacityWarn", { replicas: clampReplicas(reps), online: onlineNodes, n: onlineNodes })}</div>}

      {live && status && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, color: "var(--c-tx)", marginBottom: 6, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <strong>{t("apps.clusterLiveTasks")}</strong>
            {status.reachable && (
              <span style={{ color: status.running >= status.desired ? "var(--c-g)" : "var(--c-am)" }}>
                {t("apps.clusterRunningOf", { running: status.running, desired: status.desired })}
              </span>
            )}
          </div>
          {!status.reachable ? (
            <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.clusterStatusUnavailable")}</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {status.tasks.map((tk, i) => {
                const failed = !tk.currentState.startsWith("Running");
                return (
                  <div key={`${tk.slot}-${i}`} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "baseline", fontSize: 12, fontFamily: "var(--font-mono, monospace)" }}>
                    <span style={{ color: "var(--c-tx)" }}>{tk.slot}</span>
                    {tk.node && <span style={{ color: "var(--c-tx3)" }}>{t("apps.clusterTaskNode", { node: tk.node })}</span>}
                    <span style={{ color: failed ? "var(--c-r)" : "var(--c-g)" }}>{tk.currentState}{tk.error ? ` — ${tk.error}` : ""}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {cluster && cluster !== clusterId && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.clusterSaveToDeploy")}</div>}
      {hasVolumes && pinnedHere && (
        <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.clusterPinnedBanner", { node: detail?.servers.find((s) => s.id === constraintServerId)?.name ?? constraintServerId })}</div>
      )}
      {hasVolumes && cluster && !pinnedHere && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.clusterStatefulHint")}</div>}

      {cluster && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.clusterDeployNote")}</div>}
      {swarmClusters.length === 0 && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.clusterNoSwarms")}</div>}
      {clusterId && <PlacementPicker appId={id} clusterId={clusterId} initial={placement} canWrite={true} />}
      {leftBehind && (
        <div role="alert" style={{ marginTop: 10, padding: 10, border: "1px solid var(--c-am)", borderRadius: "var(--r1)", fontSize: 12, color: "var(--c-tx)" }}>
          <strong>{t("apps.clusterDataTitle")}</strong>
          <p style={{ margin: "4px 0" }}>{dataServer ? t("apps.clusterDataOn", { server: dataServer }) : t("apps.clusterDataElsewhere")}</p>
          <p style={{ margin: "4px 0 8px", color: "var(--c-tx3)" }}>{t("apps.clusterDataHow")}</p>
          <Btn variant="danger" onClick={() => save.mutate({ ...save.variables, acknowledgeDataLeftBehind: true })} disabled={save.isPending}>{t("apps.clusterDataLeave")}</Btn>
        </div>
      )}
      {mayRun && (
        <div role="alert" style={{ marginTop: 10, padding: 10, border: "1px solid var(--c-am)", borderRadius: "var(--r1)", fontSize: 12, color: "var(--c-tx)" }}>
          <strong>{t("apps.clusterServiceTitle")}</strong>
          <p style={{ margin: "4px 0 8px" }}>{t("apps.clusterServiceHow")}</p>
          <Btn variant="danger" onClick={() => save.mutate({ ...save.variables, acknowledgeServiceMayRun: true })} disabled={save.isPending}>{t("apps.clusterServiceLeave")}</Btn>
        </div>
      )}
      {save.isError && !leftBehind && !mayRun && <div style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{save.error instanceof Error ? save.error.message : t("apps.clusterSaveFailed")}</div>}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envRedeploy")}</div>}
    </SectionCard>
  );
}
