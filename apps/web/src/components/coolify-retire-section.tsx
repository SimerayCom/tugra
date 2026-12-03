"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RETIRE_FAILURE_CODES, type RetireFailureCode, type RetireView } from "@tugra/shared";
import { api, ApiError } from "../lib/api";
import { useT } from "../i18n/provider";
import { sizeText } from "../lib/coolify-cleanup";
import { Badge, Btn } from "./ui";
import { useConfirm } from "./confirm";
import { useToast } from "./toast";

const TONE = { BACKING_UP: "lapis", ARCHIVING: "lapis", RETIRED: "ok", UNDOING: "lapis", UNDONE: "muted", FAILED: "danger" } as const;
const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 };

/** The failure code of a refused request or a stopped run, as a locale key (a code the hub may add later falls back to the generic line). */
export function retireFailureKey(code: string | null | undefined): string {
  return code && (RETIRE_FAILURE_CODES as readonly string[]).includes(code) ? `coolifyCleanup.retire.failure.${code as RetireFailureCode}` : "coolifyCleanup.error.generic";
}

const running = (v: RetireView | null | undefined): boolean => !!v && (v.status === "BACKING_UP" || v.status === "ARCHIVING" || v.status === "UNDOING");

/**
 * "Retire from Coolify", shown on the cleanup card once the checklist is complete. One primary button; the destination picker lists only
 * S3 destinations with encryption on (the hub also refuses another team's). The owner types the server's name; the run is followed live.
 */
export function CoolifyRetireSection({ serverId, serverName, online }: { serverId: string; serverName: string; online: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const key = ["coolify-retire", serverId];
  const latest = useQuery({ queryKey: key, queryFn: () => api.coolifyRetireLatest(serverId), refetchInterval: (q) => (running(q.state.data) ? 2000 : false) });
  const dests = useQuery({ queryKey: ["backup-destinations"], queryFn: () => api.listDestinations(), staleTime: 60_000 });
  const usable = (dests.data ?? []).filter((d) => d.type === "S3" && d.encryptionEnabled);
  const [picked, setPicked] = useState<string>("");
  const destinationId = picked || usable[0]?.id || "";
  const start = useMutation({ mutationFn: () => api.coolifyRetireStart(serverId, { confirm: serverName, destinationId }), onSuccess: (v) => qc.setQueryData(key, v) });
  const undo = useMutation({
    mutationFn: (id: string) => api.coolifyRetireUndo(id),
    onSuccess: (v) => {
      qc.setQueryData(key, v);
      if (v.status === "UNDONE") toast(t("coolifyCleanup.retire.status.UNDONE"), "success");
    },
  });
  const v = latest.data ?? null;
  const err = start.error ?? undo.error;
  const errKey = err instanceof ApiError ? (err.code === "confirm_name_mismatch" ? "coolifyCleanup.error.confirm_name_mismatch" : err.status === 403 ? "coolifyCleanup.error.forbidden" : retireFailureKey(err.code)) : err ? "coolifyCleanup.error.generic" : null;
  const canStart = !v || v.status === "UNDONE" || v.status === "FAILED";

  const onStart = async () => {
    const ok = await confirm({ title: t("coolifyCleanup.retire.confirmTitle", { server: serverName }), body: t("coolifyCleanup.retire.confirmBody", { server: serverName }), confirmLabel: t("coolifyCleanup.retire.button"), confirmText: serverName, danger: true });
    if (ok) start.mutate();
  };
  const onUndo = async () => {
    if (!v) return;
    const ok = await confirm({ title: t("coolifyCleanup.retire.undoTitle", { server: serverName }), body: t("coolifyCleanup.retire.undoBody"), confirmLabel: t("coolifyCleanup.retire.undo") });
    if (ok) undo.mutate(v.id);
  };

  return (
    <section data-testid="coolify-retire" style={{ borderTop: "1px solid var(--c-bd)", marginTop: 16, paddingTop: 12, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <h4 style={{ margin: 0, fontSize: 13, flex: "1 1 auto" }}>{t("coolifyCleanup.retire.title")}</h4>
        {v && <Badge tone={TONE[v.status]}>{t(`coolifyCleanup.retire.status.${v.status}`)}</Badge>}
      </div>
      <p style={{ ...dim, margin: 0 }}>{t("coolifyCleanup.retire.intro")}</p>

      {canStart && usable.length === 0 && dests.isSuccess && <p role="note" style={{ ...dim, color: "var(--c-am)", margin: 0 }}>{t("coolifyCleanup.retire.noDestination")}</p>}
      {canStart && usable.length > 1 && (
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, minWidth: 0 }}>
          <span>{t("coolifyCleanup.retire.destination")}</span>
          <select value={destinationId} onChange={(e) => setPicked(e.target.value)} style={{ minHeight: 44, maxWidth: "100%" }}>
            {usable.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          <span style={dim}>{t("coolifyCleanup.retire.destinationHint")}</span>
        </label>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {canStart && (
          <Btn variant="primary" disabled={!online || !destinationId || start.isPending} loading={start.isPending} onClick={onStart} style={{ minHeight: 44 }}>
            {t("coolifyCleanup.retire.button")}
          </Btn>
        )}
        {v?.undoable && (
          <Btn variant="ghost" disabled={!online || undo.isPending} loading={undo.isPending} onClick={onUndo} style={{ minHeight: 44 }}>
            {t("coolifyCleanup.retire.undo")}
          </Btn>
        )}
      </div>

      {errKey && <p role="alert" style={{ color: "var(--c-r)", fontSize: 12.5, margin: 0 }}>{t(errKey)}</p>}
      {v?.failureCode && <p role="alert" data-testid="retire-failure" style={{ color: v.status === "RETIRED" ? "var(--c-am)" : "var(--c-r)", fontSize: 12.5, margin: 0 }}>{t(retireFailureKey(v.failureCode))}</p>}

      {v && v.backup.length > 0 && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {v.backup.map((f) => (
            <li key={f.file} style={{ display: "flex", gap: "4px 10px", flexWrap: "wrap", alignItems: "center", fontSize: 12, padding: "4px 0", minWidth: 0 }}>
              <span className="mono" style={{ overflowWrap: "anywhere", minWidth: 0 }}>{f.file}</span>
              <span style={dim}>{sizeText(f.bytes)}</span>
              <Badge tone={f.verified ? "ok" : "danger"}>{f.verified ? t("coolifyCleanup.retire.verified") : t("coolifyCleanup.retire.unverified")}</Badge>
            </li>
          ))}
        </ul>
      )}
      {v?.hostCopy && <p style={{ ...dim, margin: 0, overflowWrap: "anywhere" }}>{t("coolifyCleanup.retire.hostCopy", { path: v.hostCopy })}</p>}
    </section>
  );
}
