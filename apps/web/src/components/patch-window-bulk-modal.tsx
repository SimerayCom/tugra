"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import type { ServerView } from "../lib/types";
import { Modal } from "./modal";
import { Btn } from "./ui";
import { CheckInput, NativeSelect } from "@/components/native-controls";

const hourText = (h: number) => `${String(h).padStart(2, "0")}:00`;

/**
 * The nightly update window of many selected servers: on at one hour (each server's own time zone), or off. The list says per server what it
 * has now and why one is left out. Restarting after an update is allowed per server, with its name, so it is not offered here.
 */
export function PatchWindowBulkModal({ servers, selectedIds, onClose }: { servers: ServerView[]; selectedIds: string[]; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const chosen = servers.filter((s) => selectedIds.includes(s.id));
  const targets = chosen.filter((s) => s.canWrite && !s.bulkProtected);
  const [on, setOn] = useState(true);
  const [hour, setHour] = useState(() => targets.find((s) => s.patchWindow?.enabled)?.patchWindow?.hour ?? 3);
  const apply = useMutation({
    mutationFn: () => api.bulkSetPatchWindow(targets.map((s) => s.id), on ? { enabled: true, hour } : { enabled: false }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["servers"] }),
  });
  const result = apply.data;
  const now = (s: ServerView): string => {
    if (!s.canWrite) return t("bulk.windowReadOnly");
    if (s.bulkProtected) return t("bulk.windowProtected");
    if (result) return t(result.applied.includes(s.id) ? "bulk.windowSaved" : result.protected.includes(s.id) ? "bulk.windowProtected" : "bulk.skippedOne");
    return s.patchWindow?.enabled ? t("bulk.windowNow", { hour: hourText(s.patchWindow.hour), zone: s.timezone || "UTC" }) : t("bulk.windowNone");
  };
  const title = t("bulk.windowTitle", { n: selectedIds.length });

  return (
    <Modal
      ariaLabel={title}
      onClose={onClose}
      zIndex={9000}
      backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "8vh" }}
      cardStyle={{ width: 560, maxWidth: "92vw", background: "var(--c-sb)", padding: 20, maxHeight: "84vh", overflowY: "auto" }}
    >
      <h2 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 6px" }}>{title}</h2>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("bulk.windowHint")}</p>
      <form onSubmit={(e) => { e.preventDefault(); apply.mutate(); }}>
        {!result && (
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)" }}>
              <CheckInput checked={on} onChange={(e) => setOn(e.target.checked)} />
              {t("patching.window.label")}
            </label>
            <NativeSelect aria-label={t("patching.window.hour")} value={hour} disabled={!on} onChange={(e) => setHour(Number(e.target.value))} style={{ minHeight: 36 }}>
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>{hourText(h)}</option>
              ))}
            </NativeSelect>
          </div>
        )}
        {!result && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{t(on ? "bulk.windowReboot" : "bulk.windowOff")}</p>}
        {result && (
          <div role="status" style={{ fontSize: 13, marginBottom: 12 }}>
            {t("bulk.windowResult", { applied: result.applied.length, skipped: selectedIds.length - result.applied.length })}
          </div>
        )}
        <div style={{ maxHeight: 260, overflowY: "auto", marginBottom: 14 }}>
          {chosen.map((s) => (
            <div key={s.id} data-testid="bulk-window-row" style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 12, padding: "5px 0", borderTop: "1px solid var(--c-bd)" }}>
              <span style={{ fontWeight: 600 }}>{s.name}</span>
              <span style={{ color: !s.canWrite || s.bulkProtected ? "var(--c-am)" : "var(--c-tx3)", textAlign: "right" }}>{now(s)}</span>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
          <Btn variant="ghost" type="button" onClick={onClose}>{t("bulk.close")}</Btn>
          {!result && (
            <Btn type="submit" disabled={apply.isPending || targets.length === 0} loading={apply.isPending}>
              {t("bulk.windowApply", { n: targets.length })}
            </Btn>
          )}
        </div>
        {apply.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(apply.error as Error).message}</div>}
      </form>
    </Modal>
  );
}
