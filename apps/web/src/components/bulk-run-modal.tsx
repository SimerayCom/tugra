"use client";

import { useState } from "react";
import { ProgressRun, bulkOpAsJob } from "./progress-run";
import type { BulkOperation } from "../lib/types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { bulkSummary } from "../lib/bulk";
import { BULK_PRESETS } from "../lib/bulk-presets";
import { useT } from "../i18n/provider";
import type { ServerView } from "../lib/types";
import { Modal } from "./modal";
import { Btn } from "./ui";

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
  const [opId, setOpId] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState(() => new Date().toISOString());
  const sum = bulkSummary(servers, new Set(selectedIds));

  const run = useMutation({
    mutationFn: () => api.runBulk(selectedIds, command),
    onSuccess: (r) => {
      setStartedAt(new Date().toISOString());
      setOpId(r.opId);
    },
  });
  const op = useQuery({
    queryKey: ["bulk", opId],
    queryFn: () => api.getBulk(opId!),
    enabled: !!opId,
    refetchInterval: (q) => (q.state.data && bulkOpAsJob(q.state.data as BulkOperation, startedAt).finishedAt ? false : 1500),
  });

  return (
    <Modal
      ariaLabel={t("bulk.title", { n: selectedIds.length })}
      onClose={onClose}
      zIndex={9000}
      backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "10vh" }}
      cardStyle={{ width: 600, maxWidth: "92vw", background: "var(--c-sb)", padding: 20, maxHeight: "76vh", overflowY: "auto" }}
    >
      <h2 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 14px" }}>{t("bulk.title", { n: selectedIds.length })}</h2>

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
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <Btn variant="ghost" onClick={onClose}>{t("bulk.close")}</Btn>
            </div>
          </div>
        )}
    </Modal>
  );
}
