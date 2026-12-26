"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { bulkSummary } from "../lib/bulk";
import { useT } from "../i18n/provider";
import type { AgentUpdateItem, AgentUpdateResponse, InFlightItem, ServerView } from "../lib/types";
import { Modal } from "./modal";
import { NoteBox } from "./status-parts";
import { Btn } from "./ui";
import { InFlightList } from "./in-flight-list";
import { ProgressView, type ProgressData, type ProgressItem } from "./progress-view";
import { cutRestoresText, heldSummary, restoreIds, updateAnywayLabel } from "../lib/in-flight";

/**
 * Update the Tugra agent across many selected servers at once (fleet op). The hub signs a digest-pinned
 * update per server from its ed25519-verified release manifest — the request never names a version/image.
 * Non-writable servers are skipped (not errored); already-current and offline ones report their own status.
 */
export function AgentUpdateBulkModal({
  servers,
  selectedIds,
  onClose,
}: {
  servers: ServerView[];
  selectedIds: string[];
  onClose: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const sum = bulkSummary(servers, new Set(selectedIds));
  const nameOf = (id: string) => servers.find((s) => s.id === id)?.name ?? id;

  // The first pass updates the free servers and reports the held ones (work is in flight on them). "Update held anyway" is a second,
  // confirmed pass over just those, with force (owner/admin of their team); the two results are shown together.
  const [first, setFirst] = useState<AgentUpdateResponse | null>(null);
  const [confirmForce, setConfirmForce] = useState(false);
  const [doneAt, setDoneAt] = useState<string>();
  const apply = useMutation({
    mutationFn: async (force: boolean): Promise<AgentUpdateResponse> => {
      if (!force || !first) return api.bulkUpdateAgent(selectedIds);
      const heldIds = first.results.filter((r) => r.status === "held" && r.reason !== "force-not-permitted").map((r) => r.serverId);
      const named = restoreIds(first.results.filter((r) => heldIds.includes(r.serverId)).flatMap((r) => r.inFlight ?? [])); // the ones the question named
      const second = await api.bulkUpdateAgent(heldIds, true, named);
      const done = first.results.filter((r) => r.status !== "held" || !heldIds.includes(r.serverId));
      const results = [...done, ...second.results];
      return { ...second, results, total: results.length, sent: results.filter((r) => r.status === "sent").length, offline: results.filter((r) => r.status === "offline").length, skipped: results.filter((r) => r.status === "skipped").length, held: results.filter((r) => r.status === "held").length };
    },
    onSuccess: (res) => {
      setDoneAt(new Date().toISOString());
      setFirst(res);
      setConfirmForce(false);
      void qc.invalidateQueries({ queryKey: ["servers"] });
      void qc.invalidateQueries({ queryKey: ["agentFleetStatus"] });
    },
  });
  const applyError = apply.error as Error | null;
  const heldRows = (apply.data?.results ?? []).filter((r) => r.status === "held");
  const heldCanForce = heldRows.some((r) => r.reason !== "force-not-permitted");
  const heldItems = new Map<string, InFlightItem>();
  for (const r of heldRows) for (const i of r.inFlight ?? []) heldItems.set(`${i.kind}:${i.id}`, i);

  const forcible = heldRows.filter((r) => r.reason !== "force-not-permitted").flatMap((r) => r.inFlight ?? []);
  const cut = cutRestoresText(t, forcible);

  const rowLabel = (r: AgentUpdateItem): string => {
    if (r.status === "sent") return t("bulk.agentSent");
    if (r.status === "offline") return t("bulk.offline");
    if (r.status === "held") return t(r.reason === "force-not-permitted" ? "bulk.agentForceNotPermitted" : "bulk.agentHeld");
    const reasons: Record<string, string> = {
      "already-current": "bulk.agentCurrent",
      "no-digest-for-arch": "bulk.agentNoDigest",
      "capability-not-granted": "bulk.agentCapability",
      "not-permitted": "bulk.agentNotPermitted",
      protected: "bulk.agentProtected",
    };
    return t(reasons[r.reason ?? ""] ?? "bulk.agentSkipped");
  };
  const rowItem = (r: AgentUpdateItem): ProgressItem => ({
    id: r.serverId,
    name: nameOf(r.serverId),
    state: r.status === "sent" ? "done" : "halted",
    result: { text: rowLabel(r), tone: r.status === "sent" ? "ok" : "warn" },
  });
  // One request covers every server, so while it runs they all read as running (a second, forced pass: only the held ones).
  const progress = (): ProgressData | null => {
    const startedAt = apply.submittedAt ? new Date(apply.submittedAt).toISOString() : undefined;
    if (apply.isPending) {
      const forced = apply.variables === true && first ? first.results.filter((r) => r.status === "held" && r.reason !== "force-not-permitted").map((r) => r.serverId) : null;
      const sending = forced ?? selectedIds.filter((id) => servers.find((s) => s.id === id)?.canWrite !== false);
      const kept = forced && first ? first.results.filter((r) => !forced.includes(r.serverId)) : [];
      const items: ProgressItem[] = [...kept.map(rowItem), ...sending.map((id): ProgressItem => ({ id, name: nameOf(id), state: "running" }))];
      return { items, total: items.length, done: kept.filter((r) => r.status === "sent").length, failed: 0, startedAt };
    }
    if (apply.data?.status !== "ok") return null;
    const { results } = apply.data;
    return { items: results.map(rowItem), total: results.length, done: results.filter((r) => r.status === "sent").length, failed: 0, startedAt, finishedAt: doneAt ?? startedAt };
  };
  const view = progress();

  return (
    <Modal
      ariaLabel={t("bulk.agentUpdateTitle", { n: selectedIds.length })}
      onClose={onClose}
      zIndex={9000}
      backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "10vh" }}
      cardStyle={{ width: 540, maxWidth: "92vw", background: "var(--c-sb)", padding: 20 }}
    >
      <h2 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 6px" }}>{t("bulk.agentUpdateTitle", { n: selectedIds.length })}</h2>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("bulk.agentUpdateHint")}</p>
      {view && (
        <div style={{ marginBottom: 14 }}>
          <ProgressView data={view} keepOrder indeterminate={apply.isPending && view.done === 0} />
        </div>
      )}

      {!apply.data ? (
        <>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 12 }}>
            {t("bulk.summary", { writable: sum.writable, skipped: sum.skipped })}
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
            <Btn variant="ghost" type="button" onClick={onClose}>{t("bulk.close")}</Btn>
            <Btn type="button" onClick={() => apply.mutate(false)} loading={apply.isPending} disabled={sum.writable === 0}>
              {apply.isPending ? t("bulk.applying") : t("bulk.applyAgentUpdate")}
            </Btn>
          </div>
          {apply.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(apply.error as Error)?.message}</div>}
        </>
      ) : apply.data.status !== "ok" ? (
        <div>
          <div style={{ fontSize: 13, color: "var(--c-r)", marginBottom: 12 }}>
            {apply.data.status === "unconfigured" ? t("bulk.agentUnconfigured") : t("bulk.agentError")}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
          </div>
        </div>
      ) : (
        <div>
          <div style={{ fontSize: 13, marginBottom: 12 }}>
            {t("bulk.agentUpdateResult", { sent: apply.data.sent, offline: apply.data.offline, skipped: apply.data.skipped })}
            {apply.data.held > 0 && <> {t("bulk.agentHeldResult", { n: apply.data.held })}</>}
          </div>
          {heldRows.length > 0 && (
            <div role="status" data-testid="agent-update-held" style={{ margin: "0 0 14px", padding: 10, border: "1px solid var(--c-bd)", borderLeft: "3px solid var(--c-am)", borderRadius: "var(--r1)" }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{heldSummary(t, [...heldItems.values()])}</div>
              <InFlightList items={[...heldItems.values()]} max={4} />
              {heldCanForce && !confirmForce && (
                <Btn variant="ghost" style={{ marginTop: 8 }} onClick={() => setConfirmForce(true)}>{t("bulk.agentUpdateHeldAnyway")}</Btn>
              )}
              {heldCanForce && confirmForce && (
                <div data-testid="agent-update-force-confirm" style={{ marginTop: 8 }}>
                  <p style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 8px", lineHeight: 1.5 }}>{t("inFlight.updateAnywayAgentBody")}</p>
                  {cut && <div style={{ marginBottom: 8, overflowWrap: "anywhere" }}><NoteBox tone="danger">{cut}</NoteBox></div>}
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <Btn variant="danger" onClick={() => apply.mutate(true)} loading={apply.isPending}>{updateAnywayLabel(t, forcible)}</Btn>
                    <Btn variant="ghost" onClick={() => setConfirmForce(false)} disabled={apply.isPending}>{t("inFlight.wait")}</Btn>
                  </div>
                </div>
              )}
              {applyError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{applyError.message}</div>}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
          </div>
        </div>
      )}
    </Modal>
  );
}
