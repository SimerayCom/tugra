"use client";

import { useEffect, useState } from "react";
import { ProgressRun, bulkOpAsJob } from "./progress-run";
import type { BulkOperation } from "../lib/types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { bulkSummary } from "../lib/bulk";
import { BULK_PRESETS } from "../lib/bulk-presets";
import { useT } from "../i18n/provider";
import type { ServerView } from "../lib/types";
import { Modal } from "./modal";
import { Btn } from "./ui";

const STORE = "tugra.fleetJob.bulk-command";

/** The run this browser followed last: the command keeps running in the hub, so reopening the window goes back to it. */
function storedRun(): { id: string; startedAt: string } | null {
  try {
    const v = JSON.parse(window.localStorage.getItem(STORE) ?? "null") as { id?: unknown; startedAt?: unknown } | null;
    return v && typeof v.id === "string" && typeof v.startedAt === "string" ? { id: v.id, startedAt: v.startedAt } : null;
  } catch {
    return null;
  }
}

function storeRun(run: { id: string; startedAt: string } | null): void {
  try {
    if (run) window.localStorage.setItem(STORE, JSON.stringify(run));
    else window.localStorage.removeItem(STORE);
  } catch {
    /* storage blocked: the run is only followed while this window is open */
  }
}

export function BulkRunModal({
  servers,
  selectedIds,
  onClose,
}: {
  servers: ServerView[];
  selectedIds: string[];
  onClose: () => void;
}) {
  const t = useT();
  const [command, setCommand] = useState("");
  const [resumed, setResumed] = useState(storedRun);
  const [opId, setOpId] = useState<string | null>(resumed?.id ?? null);
  const [startedAt, setStartedAt] = useState(() => resumed?.startedAt ?? new Date().toISOString());
  const sum = bulkSummary(servers, new Set(selectedIds));

  const run = useMutation({
    mutationFn: () => api.runBulk(selectedIds, command),
    onSuccess: (r) => {
      const now = new Date().toISOString();
      storeRun({ id: r.opId, startedAt: now });
      setStartedAt(now);
      setOpId(r.opId);
    },
  });
  const op = useQuery({
    queryKey: ["bulk", opId],
    queryFn: () => api.getBulk(opId!),
    enabled: !!opId,
    refetchInterval: (q) => (q.state.data && bulkOpAsJob(q.state.data as BulkOperation, startedAt).finishedAt ? false : 1500),
  });
  const forget = () => {
    storeRun(null);
    setResumed(null);
    setOpId(null);
    run.reset();
  };
  // gone, or started by someone else on this browser: forget it instead of showing an error
  const gone = op.error instanceof ApiError && (op.error.status === 403 || op.error.status === 404);
  useEffect(() => {
    if (gone) forget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone]);
  const finished = !!op.data && !!bulkOpAsJob(op.data, startedAt).finishedAt;
  // a reopened run names its own server count, not the selection this window was opened with
  const n = resumed && opId === resumed.id && op.data ? op.data.tasks.length : selectedIds.length;

  return (
    <Modal
      ariaLabel={t("bulk.title", { n })}
      onClose={onClose}
      zIndex={9000}
      backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "10vh" }}
      cardStyle={{ width: 600, maxWidth: "92vw", background: "var(--c-sb)", padding: 20, maxHeight: "76vh", overflowY: "auto" }}
    >
      <h2 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 14px" }}>{t("bulk.title", { n })}</h2>

        {!opId ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run.mutate();
            }}
          >
            <div style={{ fontSize: 11, color: "var(--c-tx3)", marginBottom: 6 }}>{t("bulk.presets")}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
              {BULK_PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => setCommand(p.command)}
                  style={{ fontFamily: "inherit", fontSize: 12, cursor: "pointer", border: "1px solid var(--c-bd)", background: command === p.command ? "var(--c-ad)" : "transparent", color: command === p.command ? "var(--c-a)" : "var(--c-tx2)", borderRadius: 999, padding: "4px 11px" }}
                >
                  {t(`bulk.${p.labelKey}`)}
                </button>
              ))}
            </div>
            <input
              autoFocus
              className="mono"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={t("bulk.placeholder")}
              style={{ width: "100%", padding: "10px 12px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx)", fontSize: 13, marginBottom: 10 }}
              required
            />
            <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 14 }}>
              {t("bulk.summary", { writable: sum.writable, skipped: sum.skipped })}
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <Btn variant="ghost" type="button" onClick={onClose}>{t("bulk.close")}</Btn>
              <Btn type="submit" disabled={run.isPending || sum.writable === 0}>{run.isPending ? "…" : t("bulk.run")}</Btn>
            </div>
          </form>
        ) : (
          <div>
            {op.data ? (
              <div style={{ marginBottom: 14 }}>
                <div className="mono" style={{ fontSize: 12, color: "var(--c-tx2)", marginBottom: 8, overflowWrap: "anywhere" }}>{op.data.command}</div>
                <ProgressRun
                  job={bulkOpAsJob(op.data, startedAt)}
                  nameOf={(id) => servers.find((x) => x.id === id)?.name ?? id}
                  resultOf={(it) => {
                    const task = op.data!.tasks.find((x) => x.serverId === it.serverId);
                    if (!task) return null;
                    return {
                      text: task.status === "SKIPPED" ? t("bulk.skippedOne") : task.exitCode != null ? t("bulk.exit", { code: task.exitCode }) : task.status,
                      tone: task.status === "DONE" && (task.exitCode ?? 0) === 0 ? "ok" : task.status === "SKIPPED" ? "muted" : "bad",
                      detail: task.output ? task.output.slice(-600) : undefined,
                    };
                  }}
                />
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 14 }}>…</div>
            )}
            <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "0 0 10px" }}>{t("progressRun.keepsRunning")}</p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
              {/* also while it runs: a run the hub lost in a restart never ends, and it must not hold the window */}
              {(finished || resumed) && <Btn variant="ghost" onClick={forget}>{t("progressRun.newRun")}</Btn>}
              <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
            </div>
          </div>
        )}
    </Modal>
  );
}
