"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useGuardedPush } from "../../../../hooks/useUnsavedChanges";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { clickedInteractive } from "../../../../lib/row-nav";
import { useT } from "../../../../i18n/provider";
import { Btn, Card, Spinner } from "../../../../components/ui";
import { OpProgress } from "../../../../components/progress-view";
import { ErrorState } from "../../../../components/error-state";
import { Modal } from "../../../../components/modal";
import { TextInput } from "../../../../components/form";
import { useConfirm } from "../../../../components/confirm";
import { useToast } from "../../../../components/toast";
import { BulkRunModal } from "../../../../components/bulk-run-modal";
import { NodeDrainPanel } from "../../../../components/node-drain-panel";
import { NodeLabelsEditor } from "../../../../components/node-labels-editor";
import type { ClusterDetail, SwarmStatus, SwarmView } from "../../../../lib/types";
import { statusLabel } from "../../../../lib/status";
import { PageTitle } from "../../../../components/page-header";
import { CheckInput, NativeSelect } from "@/components/native-controls";

const SWARM_COLOR: Record<SwarmStatus, string> = {
  NONE: "var(--c-tx3)",
  FORMING: "var(--c-run)",
  ACTIVE: "var(--c-g)",
  DEGRADED: "var(--c-am)",
  DISSOLVING: "var(--c-run)",
  JOINING: "var(--c-run)",
};

function StatCard({ label, value, sub, warn }: { label: string; value: string; sub?: string; warn?: boolean }) {
  return (
    <Card style={{ padding: 16, flex: "1 1 160px", minWidth: 0 }}>
      <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{value}</div>
      {sub && <div style={{ fontSize: 12, color: warn ? "var(--c-r)" : "var(--c-tx3)", marginTop: 2 }}>{sub}</div>}
    </Card>
  );
}

export default function ClusterDetailPage() {
  const t = useT();
  const router = useRouter();
  const push = useGuardedPush();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const id = String(useParams().id);

  const { data: cluster, isLoading, isError, refetch } = useQuery({ queryKey: ["cluster", id], queryFn: () => api.getCluster(id) });
  const [managing, setManaging] = useState(false);
  const [running, setRunning] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [forming, setForming] = useState(false);
  const [addingNode, setAddingNode] = useState(false);
  const [addingManager, setAddingManager] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  const { data: swarm, isLoading: swarmLoading, refetch: refetchSwarm, isRefetching: swarmRefetching } = useQuery({
    queryKey: ["swarm", id],
    queryFn: () => api.getSwarmStatus(id),
  });
  // Any swarm-topology change can shift the resolved ingress pool (members, primary, online set) → refresh it too.
  const invalidateSwarm = () => {
    qc.invalidateQueries({ queryKey: ["swarm", id] });
    qc.invalidateQueries({ queryKey: ["cluster", id] });
    qc.invalidateQueries({ queryKey: ["ingress", id] });
  };
  const dissolve = useMutation({
    mutationFn: () => api.dissolveSwarm(id),
    onSuccess: invalidateSwarm,
    onError: (e) => toast(e instanceof Error ? e.message : t("clusters.swarmActionFailed"), "error"),
  });

  // One node at a time shows what draining or removing it does; the panel holds the button that does it.
  const [emptying, setEmptying] = useState<{ serverId: string; action: "drain" | "remove" } | null>(null);
  const activate = useMutation({
    mutationFn: (n: { serverId: string; name: string }) => api.activateNode(id, n.serverId),
    onSuccess: (_r, n) => { invalidateSwarm(); toast(t("clusters.activateDone", { name: n.name }), "success"); },
    onError: (e) => toast(e instanceof Error ? e.message : t("clusters.activateFailed"), "error"),
  });

  // Per-manager in-flight set for demote — two manager rows can be acted on independently.
  const [demotingIds, setDemotingIds] = useState<Set<string>>(new Set());
  const demote = useMutation({
    mutationFn: (v: { serverId: string; ack?: boolean }) =>
      v.ack ? api.removeManager(id, v.serverId, { acknowledgeEvenQuorum: true }) : api.removeManager(id, v.serverId),
    onSuccess: (_r, v) => { invalidateSwarm(); toast(t("clusters.demoteDone", { name: swarm?.nodes.find((x) => x.serverId === v.serverId)?.name ?? "" }), "success"); },
    onError: async (e, v) => {
      const msg = e instanceof Error ? e.message : "";
      // Even-quorum guard (e.g. demoting 3→2 managers): offer an acknowledge-and-retry, same affordance as the
      // Add-manager modal, instead of dead-ending in a toast the operator can't act on.
      if (!v.ack && /even manager count/i.test(msg) && (await confirm({ body: msg, confirmLabel: t("clusters.acknowledgeAndRetry") }))) {
        demote.mutate({ serverId: v.serverId, ack: true });
        return;
      }
      toast(msg || t("clusters.removeManagerFailed"), "error");
    },
  });

  const del = useMutation({
    mutationFn: () => api.deleteCluster(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["clusters"] }); router.replace("/clusters"); },
    onError: (e) => toast(e instanceof Error ? e.message : t("clusters.deleteFailed"), "error"),
  });

  // Ingress HA — only meaningful once a swarm is ACTIVE/DEGRADED (the only states the ingress API
  // accepts; FORMING/JOINING/DISSOLVING would 400 the getIngress query).
  const swarmFormedForIngress = !!swarm && (swarm.swarmStatus === "ACTIVE" || swarm.swarmStatus === "DEGRADED");
  const { data: ingress } = useQuery({
    queryKey: ["ingress", id],
    queryFn: () => api.getIngress(id),
    enabled: swarmFormedForIngress,
  });
  const setClientIp = useMutation({
    // the replicas shown count the nodes that serve now, not the stored setting: never send them back with this switch
    mutationFn: (on: boolean) => api.setIngressReplicas(id, undefined, on),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["ingress", id] }),
    onError: (e) => toast(e instanceof Error ? e.message : t("clusters.ingressUpdateFailed"), "error"),
  });
  const toggleClientIp = async (on: boolean) => {
    if (await confirm({ title: t("clusters.ingressClientIpTitle"), body: t(on ? "clusters.ingressClientIpOnBody" : "clusters.ingressClientIpOffBody"), confirmLabel: t(on ? "clusters.ingressClientIpOn" : "clusters.ingressClientIpOff") })) setClientIp.mutate(on);
  };
  const setIngress = useMutation({
    mutationFn: (replicas: number) => api.setIngressReplicas(id, replicas),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["ingress", id] }),
    onError: (e) => toast(e instanceof Error ? e.message : t("clusters.ingressUpdateFailed"), "error"),
  });

  if (isLoading) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;
  if (isError || !cluster) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => refetch()} /></div>;

  const h = cluster.health;
  const memberIds = cluster.servers.map((s) => s.id);
  // Members that are online, swarm-capable, and not yet joined — eligible for a live "Add node".
  const joinCandidates = swarm ? swarm.nodes.filter((n) => !n.swarmRole && n.status === "ONLINE" && n.swarmCapable) : [];
  // Online, swarm-capable members that are NOT already a manager — eligible to be promoted/joined as a manager.
  const managerCandidates = swarm ? swarm.nodes.filter((n) => n.swarmRole !== "MANAGER" && n.status === "ONLINE" && n.swarmCapable) : [];
  const managerCount = swarm ? swarm.nodes.filter((n) => n.swarmRole === "MANAGER").length : 0;
  const swarmFormed = swarm?.swarmStatus === "ACTIVE" || swarm?.swarmStatus === "DEGRADED";

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageTitle
        title={cluster.name}
        subtitle={cluster.description}
        actions={cluster.canWrite && (
          <>
            <Btn variant="ghost" onClick={() => setRenaming(true)}>{t("clusters.rename")}</Btn>
            <Btn
              variant="danger"
              disabled={del.isPending}
              onClick={async () => {
                if (await confirm({ body: t("clusters.deleteConfirm"), danger: true, confirmText: cluster.name })) del.mutate();
              }}
            >
              {t("clusters.delete")}
            </Btn>
          </>
        )}
      />

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 18 }}>
        <StatCard
          label={t("clusters.nodes")}
          value={`${h.nodes.online}/${h.nodes.total}`}
          sub={h.nodes.offline > 0 ? t("clusters.offlineWarn", { n: h.nodes.offline }) : t("clusters.nodesOnline", { online: h.nodes.online, total: h.nodes.total })}
          warn={h.nodes.offline > 0}
        />
        <StatCard label={t("clusters.apps")} value={`${h.apps.running}/${h.apps.total}`} sub={t("clusters.appsRunning", { running: h.apps.running, total: h.apps.total })} />
      </div>

      <Card style={{ padding: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          <div style={{ fontWeight: 600 }}>{t("clusters.members")}</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {memberIds.length > 0 && <Btn variant="ghost" onClick={() => setRunning(true)}>{t("clusters.runCommand")}</Btn>}
            {cluster.canWrite && <Btn onClick={() => setManaging(true)}>{t("clusters.manageMembers")}</Btn>}
          </div>
        </div>
        {cluster.servers.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("clusters.noMembers")}</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {cluster.servers.map((s) => (
              <div
                key={s.id}
                className="row-link"
                onClick={(e) => { if (!clickedInteractive(e)) push(`/servers/${s.id}`); }}
                style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" }}
              >
                <span style={{ width: 8, height: 8, borderRadius: 999, background: s.status === "ONLINE" ? "var(--c-g)" : s.status === "OFFLINE" ? "var(--c-r)" : "var(--c-am)" }} />
                <Link href={`/servers/${s.id}`} style={{ fontWeight: 600, fontSize: 13, color: "inherit", textDecoration: "none" }}>{s.name}</Link>
                {s.publicIp && <span className="mono" style={{ fontSize: 12, color: "var(--c-tx3)" }}>{s.publicIp}</span>}
                <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--c-tx3)" }}>{statusLabel(t, s.status)}</span>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card style={{ padding: 18, marginTop: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          <div>
            <div style={{ fontWeight: 600 }}>{t("clusters.swarm")}</div>
            <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 2 }}>{t("clusters.swarmHint")}</div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {swarm && swarm.swarmStatus !== "NONE" && (
              <Btn variant="ghost" disabled={swarmRefetching} onClick={() => refetchSwarm()}>{t("clusters.refresh")}</Btn>
            )}
            {cluster.canWrite && swarm?.swarmStatus === "NONE" && memberIds.length > 0 && (
              <Btn onClick={() => setForming(true)}>{t("clusters.formSwarm")}</Btn>
            )}
            {cluster.canWrite && swarm?.swarmStatus === "ACTIVE" && joinCandidates.length > 0 && (
              <Btn onClick={() => setAddingNode(true)}>{t("clusters.addNode")}</Btn>
            )}
            {cluster.canWrite && swarmFormed && (
              <Btn variant="ghost" onClick={() => setAdvanced((v) => !v)}>{t("clusters.managersAdvanced")} {advanced ? "▴" : "▾"}</Btn>
            )}
            {cluster.canWrite && swarmFormed && advanced && managerCandidates.length > 0 && (
              <Btn onClick={() => setAddingManager(true)}>{t("clusters.addManager")}</Btn>
            )}
            {cluster.canWrite && swarm && swarm.swarmStatus !== "NONE" && (
              <Btn
                variant="danger"
                disabled={dissolve.isPending}
                onClick={async () => {
                  if (await confirm({ body: t("clusters.dissolveConfirm"), danger: true, confirmText: cluster.name })) dissolve.mutate();
                }}
              >
                {t("clusters.dissolveSwarm")}
              </Btn>
            )}
          </div>
        </div>
        {dissolve.isPending && <OpProgress title={t("progressRun.dissolveRunning")} since={dissolve.submittedAt} />}
        {swarmLoading || !swarm ? (
          <Spinner />
        ) : swarm.swarmStatus === "NONE" ? (
          <div style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("clusters.swarmNone")}</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, color: SWARM_COLOR[swarm.swarmStatus] }}>
                <span style={{ width: 8, height: 8, borderRadius: 999, background: SWARM_COLOR[swarm.swarmStatus] }} />
                {swarm.swarmStatus}
              </span>
              {swarm.managerServerId && (
                <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>
                  {t("clusters.swarmManager")}: {cluster.servers.find((s) => s.id === swarm.managerServerId)?.name ?? swarm.managerServerId}
                </span>
              )}
            </div>
            {swarm.quorum && !swarm.quorum.hasQuorum && (
              <div role="alert" style={{ fontSize: 12, color: "var(--c-am)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 10px" }}>
                {t("clusters.quorumLost", { online: swarm.quorum.managersOnline, total: swarm.quorum.managers })}
              </div>
            )}
            {swarm.quorum && swarm.quorum.managers > 1 && swarm.quorum.hasQuorum && (
              <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
                {t("clusters.quorumHealthy", { online: swarm.quorum.managersOnline, total: swarm.quorum.managers })}
              </div>
            )}
            {swarm.swarmLastError && (
              <div style={{ fontSize: 12, color: "var(--c-am)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 10px" }}>
                {swarm.swarmLastError}
              </div>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {swarm.nodes.map((n) => {
                const liveNode = swarm.live?.find((x) => x.id === n.swarmNodeId) ?? null;
                return (
                <div key={n.serverId} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: n.swarmRole === "MANAGER" ? "var(--c-a)" : n.swarmRole === "WORKER" ? "var(--c-tx2)" : "var(--c-tx3)", minWidth: 60 }}>
                    {n.swarmRole === "MANAGER" ? t("clusters.swarmManager") : n.swarmRole === "WORKER" ? t("clusters.swarmWorker") : (n.swarmRole ?? "—")}
                  </span>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{n.name}</span>
                  {n.swarmRole === "MANAGER" && n.serverId === swarm.managerServerId && (
                    <span style={{ fontSize: 12, fontWeight: 700, color: "var(--c-a)", border: "1px solid var(--c-a)", borderRadius: 999, padding: "1px 7px" }}>
                      {t("clusters.primaryManager")}
                    </span>
                  )}
                  {n.swarmError && <span style={{ fontSize: 12, color: "var(--c-r)" }}>{n.swarmError}</span>}
                  <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--c-tx3)" }}>{statusLabel(t, n.status)}</span>
                  {cluster.canWrite && n.swarmRole === "MANAGER" && n.serverId !== swarm.managerServerId && managerCount > 1 && (
                    <Btn
                      variant="ghost"
                      style={{ fontSize: 12, padding: "4px 8px" }}
                      disabled={demotingIds.has(n.serverId)}
                      loading={demotingIds.has(n.serverId)}
                      onClick={async () => {
                        if (await confirm({ body: t("clusters.demoteConfirm", { name: n.name }) })) {
                          setDemotingIds((prev) => new Set(prev).add(n.serverId));
                          demote.mutate({ serverId: n.serverId }, {
                            onSettled: () => setDemotingIds((prev) => { const next = new Set(prev); next.delete(n.serverId); return next; }),
                          });
                        }
                      }}
                    >
                      {demotingIds.has(n.serverId) ? t("clusters.demotingManager") : t("clusters.demoteManager")}
                    </Btn>
                  )}
                  {liveNode?.availability === "drain" && (
                    <span style={{ fontSize: 12, fontWeight: 700, color: "var(--c-am)", border: "1px solid var(--c-am)", borderRadius: 999, padding: "1px 7px" }}>{t("clusters.drained")}</span>
                  )}
                  {cluster.canWrite && n.swarmRole && liveNode && (liveNode.availability === "drain" ? (
                    <Btn
                      variant="ghost"
                      style={{ fontSize: 12, padding: "4px 8px" }}
                      loading={activate.isPending && activate.variables?.serverId === n.serverId}
                      disabled={activate.isPending}
                      onClick={() => activate.mutate({ serverId: n.serverId, name: n.name })}
                    >
                      {t("clusters.activateNode")}
                    </Btn>
                  ) : (
                    <Btn
                      variant="ghost"
                      style={{ fontSize: 12, padding: "4px 8px" }}
                      disabled={emptying?.serverId === n.serverId}
                      onClick={() => setEmptying({ serverId: n.serverId, action: "drain" })}
                    >
                      {t("clusters.drainOpen")}
                    </Btn>
                  ))}
                  {cluster.canWrite && n.swarmRole === "WORKER" && (
                    <Btn
                      variant="dangerGhost"
                      style={{ fontSize: 12, padding: "4px 8px" }}
                      disabled={emptying?.serverId === n.serverId}
                      onClick={() => setEmptying({ serverId: n.serverId, action: "remove" })}
                    >
                      {t("clusters.removeOpen")}
                    </Btn>
                  )}
                  {cluster.canWrite && liveNode && <NodeLabelsEditor clusterId={id} nodeId={liveNode.id} labels={liveNode.labels} />}
                  {cluster.canWrite && emptying?.serverId === n.serverId && (
                    <NodeDrainPanel
                      key={emptying.action}
                      clusterId={id}
                      serverId={n.serverId}
                      name={n.name}
                      action={emptying.action}
                      onClose={() => setEmptying(null)}
                      onDone={() => { setEmptying(null); invalidateSwarm(); }}
                    />
                  )}
                </div>
                );
              })}
            </div>
            {swarm.live && swarm.live.length > 0 && (
              <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
                {t("clusters.swarmLive")}: {swarm.live.map((l) => `${l.hostname} (${l.role}/${l.state})`).join(", ")}
              </div>
            )}
          </div>
        )}
      </Card>

      {swarmFormedForIngress && (
        <Card style={{ padding: 18, marginTop: 18 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
            <div>
              <div style={{ fontWeight: 600 }}>{t("clusters.ingressTitle")}</div>
              <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 2 }}>{t("clusters.ingressHint")}</div>
            </div>
            {cluster.canWrite && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("clusters.ingressReplicas")}</span>
                <div style={{ display: "flex", gap: 4 }}>
                  {[1, 2, 3].map((n) => (
                    <Btn
                      key={n}
                      variant={ingress?.replicas === n ? "primary" : "ghost"}
                      style={{ fontSize: 12, padding: "4px 10px" }}
                      disabled={setIngress.isPending}
                      onClick={() => setIngress.mutate(n)}
                    >
                      {n}
                    </Btn>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 10 }}>{t("clusters.ingressReplicasHint")}</div>
          {cluster.canWrite && ingress && (
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, marginBottom: 10, cursor: "pointer" }}>
              <CheckInput checked={ingress.clientIp === true} disabled={setClientIp.isPending} onChange={(e) => void toggleClientIp(e.target.checked)} style={{ marginTop: 2 }} />
              <span>
                {t("clusters.ingressClientIp")}
                <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}>{t("clusters.ingressClientIpHint")}</span>
              </span>
            </label>
          )}
          {ingress && ingress.nodes.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>{t("clusters.ingressNodes")}</div>
              {ingress.nodes.map((n) => (
                <div key={n.id} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{n.name}</span>
                  <span className="mono" style={{ marginLeft: "auto", fontSize: 12, color: "var(--c-tx3)" }}>{n.ip ?? "—"}</span>
                </div>
              ))}
              <div style={{ fontSize: 12, color: "var(--c-am)" }}>{t("clusters.ingressDnsHint")}</div>
            </div>
          )}
        </Card>
      )}

      {managing && <ManageMembersModal cluster={cluster} onClose={() => setManaging(false)} />}
      {renaming && <RenameModal cluster={cluster} onClose={() => setRenaming(false)} />}
      {running && <ClusterRunModal cluster={cluster} memberIds={memberIds} onClose={() => setRunning(false)} />}
      {forming && <FormSwarmModal cluster={cluster} onClose={() => setForming(false)} />}
      {addingNode && swarm && <AddNodeModal cluster={cluster} swarm={swarm} onClose={() => setAddingNode(false)} />}
      {addingManager && swarm && <AddManagerModal cluster={cluster} swarm={swarm} onClose={() => setAddingManager(false)} />}
    </div>
  );
}

function ManageMembersModal({ cluster, onClose }: { cluster: ClusterDetail; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const { data: allServers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  const teamServers = allServers.filter((s) => s.teamId === cluster.teamId);
  const [selected, setSelected] = useState<Set<string>>(new Set(cluster.servers.map((s) => s.id)));
  const save = useMutation({
    mutationFn: () => api.setClusterServers(cluster.id, [...selected]),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["cluster", cluster.id] }); qc.invalidateQueries({ queryKey: ["clusters"] }); onClose(); },
  });
  const toggle = (sid: string) => setSelected((prev) => { const n = new Set(prev); n.has(sid) ? n.delete(sid) : n.add(sid); return n; });

  return (
    <Modal onClose={onClose} ariaLabel={t("clusters.manageMembers")} cardStyle={{ width: 460, maxWidth: "92vw" }}>
      <div style={{ fontWeight: 700, marginBottom: 12 }}>{t("clusters.manageMembers")}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: "50vh", overflowY: "auto" }}>
        {teamServers.map((s) => (
          <label key={s.id} style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", padding: "6px 8px", borderRadius: "var(--r1)", fontSize: 13 }}>
            <CheckInput checked={selected.has(s.id)} onChange={() => toggle(s.id)} />
            <span style={{ fontWeight: 600 }}>{s.name}</span>
            <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--c-tx3)" }}>{statusLabel(t, s.status)}</span>
          </label>
        ))}
      </div>
      {save.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{save.error instanceof Error ? save.error.message : t("clusters.saveMembersFailed")}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
        <Btn variant="ghost" onClick={onClose}>{t("common.cancel")}</Btn>
        <Btn onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? "…" : t("clusters.saveMembers")}</Btn>
      </div>
    </Modal>
  );
}

function RenameModal({ cluster, onClose }: { cluster: ClusterDetail; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [name, setName] = useState(cluster.name);
  const [description, setDescription] = useState(cluster.description ?? "");
  const save = useMutation({
    mutationFn: () => api.updateCluster(cluster.id, { name: name.trim(), description: description.trim() }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["cluster", cluster.id] }); qc.invalidateQueries({ queryKey: ["clusters"] }); onClose(); },
  });
  return (
    <Modal onClose={onClose} ariaLabel={t("clusters.rename")}>
      <div style={{ fontWeight: 700, marginBottom: 12 }}>{t("clusters.rename")}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <TextInput value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <TextInput value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("clusters.descriptionPlaceholder")} />
      </div>
      {save.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{save.error instanceof Error ? save.error.message : t("clusters.renameFailed")}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
        <Btn variant="ghost" onClick={onClose}>{t("common.cancel")}</Btn>
        <Btn onClick={() => save.mutate()} disabled={save.isPending || !name.trim()}>{save.isPending ? "…" : t("clusters.saveMembers")}</Btn>
      </div>
    </Modal>
  );
}

/** Reuses the fleet BulkRunModal, pre-targeted to the cluster's member servers. While the server list
 *  loads (or if it fails) we render a small modal instead of nothing — so the action is never a dead end. */
function ClusterRunModal({ cluster, memberIds, onClose }: { cluster: ClusterDetail; memberIds: string[]; onClose: () => void }) {
  const t = useT();
  const { data: allServers, isLoading, isError, refetch } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  if (isLoading || isError || !allServers) {
    return (
      <Modal onClose={onClose} ariaLabel={t("clusters.runCommand")}>
        {isError ? <ErrorState onRetry={() => refetch()} /> : <Spinner />}
      </Modal>
    );
  }
  return <BulkRunModal servers={allServers.filter((s) => s.teamId === cluster.teamId)} selectedIds={memberIds} onClose={onClose} />;
}

/** Pick a manager (from the online members) and optionally override the advertise address, then form the
 *  swarm. Every other online member joins as a worker. */
function FormSwarmModal({ cluster, onClose }: { cluster: ClusterDetail; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const online = cluster.servers.filter((s) => s.status === "ONLINE");
  const [managerServerId, setManagerServerId] = useState(online[0]?.id ?? "");
  const [advertiseAddr, setAdvertiseAddr] = useState("");
  const form = useMutation({
    mutationFn: () => api.formSwarm(cluster.id, { managerServerId, advertiseAddr: advertiseAddr.trim() || undefined }),
    onSuccess: () => {
      toast(t("clusters.swarmFormed", { name: online.find((s) => s.id === managerServerId)?.name ?? "" }), "success");
      qc.invalidateQueries({ queryKey: ["swarm", cluster.id] });
      qc.invalidateQueries({ queryKey: ["cluster", cluster.id] });
      qc.invalidateQueries({ queryKey: ["ingress", cluster.id] });
      onClose();
    },
  });
  return (
    <Modal onClose={onClose} ariaLabel={t("clusters.formSwarm")} cardStyle={{ width: 460, maxWidth: "92vw" }}>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>{t("clusters.formSwarm")}</div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 12 }}>{t("clusters.formSwarmHint")}</div>
      <label style={{ fontSize: 12, fontWeight: 600 }}>{t("clusters.swarmManager")}</label>
      <NativeSelect
        aria-label={t("clusters.swarmManager")}
        value={managerServerId}
        onChange={(e) => setManagerServerId(e.target.value)}
        style={{ width: "100%", marginTop: 6, padding: "8px 10px", borderRadius: "var(--r1)", border: "1px solid var(--c-bd)", background: "var(--c-bg)", color: "var(--c-tx)" }}
      >
        {online.length === 0 && <option value="">{t("clusters.noOnlineMembers")}</option>}
        {online.map((s) => (
          <option key={s.id} value={s.id}>{s.name}</option>
        ))}
      </NativeSelect>
      <div style={{ marginTop: 12 }}>
        <label style={{ fontSize: 12, fontWeight: 600 }}>{t("clusters.advertiseAddr")}</label>
        <TextInput value={advertiseAddr} onChange={(e) => setAdvertiseAddr(e.target.value)} placeholder={t("clusters.advertiseAddrPlaceholder")} />
      </div>
      <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 10 }}>{t("clusters.swarmPortsWarn")}</div>
      {form.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{form.error instanceof Error ? form.error.message : t("clusters.swarmActionFailed")}</div>}
      {form.isPending && <OpProgress title={t("clusters.formingSwarm")} />}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
        <Btn variant="ghost" onClick={onClose}>{t("common.cancel")}</Btn>
        <Btn onClick={() => form.mutate()} loading={form.isPending} disabled={!managerServerId}>{form.isPending ? t("clusters.formingSwarm") : t("clusters.formSwarm")}</Btn>
      </div>
    </Modal>
  );
}

function AddNodeModal({ cluster, swarm, onClose }: { cluster: ClusterDetail; swarm: SwarmView; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const candidates = swarm.nodes.filter((n) => !n.swarmRole && n.status === "ONLINE" && n.swarmCapable);
  const [serverId, setServerId] = useState(candidates[0]?.serverId ?? "");
  const join = useMutation({
    mutationFn: () => api.joinSwarmNode(cluster.id, { serverId }),
    onSuccess: () => {
      toast(t("clusters.nodeJoined", { name: candidates.find((n) => n.serverId === serverId)?.name ?? "" }), "success");
      qc.invalidateQueries({ queryKey: ["swarm", cluster.id] });
      qc.invalidateQueries({ queryKey: ["cluster", cluster.id] });
      qc.invalidateQueries({ queryKey: ["ingress", cluster.id] });
      onClose();
    },
  });
  return (
    <Modal onClose={onClose} ariaLabel={t("clusters.addNode")} cardStyle={{ width: 420, maxWidth: "92vw" }}>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>{t("clusters.addNode")}</div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 12 }}>{t("clusters.addNodeHint")}</div>
      <label style={{ fontSize: 12, fontWeight: 600 }}>{t("clusters.addNodeServer")}</label>
      <NativeSelect
        aria-label={t("clusters.addNodeServer")}
        value={serverId}
        onChange={(e) => setServerId(e.target.value)}
        style={{ width: "100%", marginTop: 6, padding: "8px 10px", borderRadius: "var(--r1)", border: "1px solid var(--c-bd)", background: "var(--c-bg)", color: "var(--c-tx)" }}
      >
        {candidates.map((n) => (
          <option key={n.serverId} value={n.serverId}>{n.name}</option>
        ))}
      </NativeSelect>
      {join.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{join.error instanceof Error ? join.error.message : t("clusters.addNodeFailed")}</div>}
      {join.isPending && <OpProgress title={t("clusters.joiningNode")} />}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
        <Btn variant="ghost" onClick={onClose}>{t("common.cancel")}</Btn>
        <Btn onClick={() => join.mutate()} loading={join.isPending} disabled={!serverId}>{join.isPending ? t("clusters.joiningNode") : t("clusters.addNode")}</Btn>
      </div>
    </Modal>
  );
}

/** Add a MANAGER: promote an eligible online worker, or have a fresh member join directly as a
 *  manager. If the hub refuses because the resulting manager count would be even, surface an inline
 *  "Proceed anyway" checkbox that re-submits with acknowledgeEvenQuorum. */
function AddManagerModal({ cluster, swarm, onClose }: { cluster: ClusterDetail; swarm: SwarmView; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const candidates = swarm.nodes.filter((n) => n.swarmRole !== "MANAGER" && n.status === "ONLINE" && n.swarmCapable);
  const [serverId, setServerId] = useState(candidates[0]?.serverId ?? "");
  const [ack, setAck] = useState(false);
  const add = useMutation({
    mutationFn: () => api.addManager(cluster.id, { serverId, acknowledgeEvenQuorum: ack || undefined }),
    onSuccess: () => {
      toast(t("clusters.managerAdded", { name: candidates.find((n) => n.serverId === serverId)?.name ?? "" }), "success");
      qc.invalidateQueries({ queryKey: ["swarm", cluster.id] });
      qc.invalidateQueries({ queryKey: ["cluster", cluster.id] });
      qc.invalidateQueries({ queryKey: ["ingress", cluster.id] });
      onClose();
    },
  });
  const errMsg = add.error instanceof Error ? add.error.message : add.isError ? t("clusters.addManagerFailed") : null;
  const evenBlocked = !!errMsg && /even manager count/i.test(errMsg);
  return (
    <Modal onClose={onClose} ariaLabel={t("clusters.addManager")} cardStyle={{ width: 460, maxWidth: "92vw" }}>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>{t("clusters.addManager")}</div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 12 }}>{t("clusters.addManagerHint")}</div>
      {candidates.length === 0 ? (
        <div style={{ fontSize: 12, color: "var(--c-am)" }}>{t("clusters.noEligibleServers")}</div>
      ) : (
        <>
          <label style={{ fontSize: 12, fontWeight: 600 }}>{t("clusters.addManagerServer")}</label>
          <NativeSelect
            aria-label={t("clusters.addManagerServer")}
            value={serverId}
            onChange={(e) => setServerId(e.target.value)}
            style={{ width: "100%", marginTop: 6, padding: "8px 10px", borderRadius: "var(--r1)", border: "1px solid var(--c-bd)", background: "var(--c-bg)", color: "var(--c-tx)" }}
          >
            {candidates.map((n) => (
              <option key={n.serverId} value={n.serverId}>{n.name}</option>
            ))}
          </NativeSelect>
          <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 10 }}>{t("clusters.swarmPortsWarn")}</div>
        </>
      )}
      {errMsg && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{errMsg}</div>}
      {evenBlocked && (
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginTop: 8 }}>
          <CheckInput checked={ack} onChange={(e) => setAck(e.target.checked)} />
          {t("clusters.acknowledgeAndRetry")}
        </label>
      )}
      {add.isPending && <OpProgress title={t("clusters.addingManager")} />}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
        <Btn variant="ghost" onClick={onClose}>{t("common.cancel")}</Btn>
        <Btn onClick={() => add.mutate()} loading={add.isPending} disabled={!serverId || (evenBlocked && !ack)}>{add.isPending ? t("clusters.addingManager") : t("clusters.addManager")}</Btn>
      </div>
    </Modal>
  );
}
