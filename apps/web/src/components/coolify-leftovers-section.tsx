"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CleanupView } from "@tugra/shared";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { cleanupErrorKey } from "../lib/coolify-cleanup";
import { Btn } from "./ui";
import { useConfirm } from "./confirm";
import { NativeSelect } from "@/components/native-controls";

const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 };

/**
 * After a cleanup: the folders it kept under /data/coolify. One button, an encrypted destination and the server's name typed; the hub
 * archives them, reads the archive back and only then removes what nothing uses.
 */
export function CoolifyLeftoversSection({ view, serverName, online, teamId }: { view: CleanupView; serverName: string; online: boolean; teamId?: string }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const left = view.remnants.filter((r) => r.kind === "directory" && r.reason !== "in_use");
  const archives = [...new Set(view.results.flatMap((r) => (r.archive ? [r.archive] : [])))];
  const dests = useQuery({ queryKey: ["backup-destinations"], queryFn: () => api.listDestinations(), staleTime: 60_000, enabled: left.length > 0 });
  const usable = (dests.data ?? []).filter((d) => d.teamId === teamId && d.type === "S3" && d.encryptionEnabled);
  const [picked, setPicked] = useState<string>("");
  const destinationId = picked || usable[0]?.id || "";
  const remove = useMutation({
    mutationFn: () => api.coolifyCleanupLeftovers(view.id, { confirm: serverName, destinationId }),
    onSuccess: (v) => qc.setQueryData(["coolify-cleanup", view.serverId], v),
  });
  if (left.length === 0 && archives.length === 0) return null;

  const onRemove = async () => {
    const ok = await confirm({ title: t("coolifyCleanup.leftovers.confirmTitle", { server: serverName }), body: t("coolifyCleanup.leftovers.confirmBody", { server: serverName }), confirmLabel: t("coolifyCleanup.leftovers.button"), confirmText: serverName, danger: true });
    if (ok) remove.mutate();
  };

  return (
    <section data-testid="coolify-leftovers" style={{ borderTop: "1px solid var(--c-bd)", marginTop: 16, paddingTop: 12, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <h4 style={{ margin: 0, fontSize: 13 }}>{t("coolifyCleanup.leftovers.title")}</h4>
      {archives.map((name) => (
        <p key={name} style={{ ...dim, margin: 0, overflowWrap: "anywhere" }}>{t("coolifyCleanup.leftovers.archived", { name })}</p>
      ))}
      {left.length > 0 && (
        <>
          <p style={{ ...dim, margin: 0 }}>{t("coolifyCleanup.leftovers.intro")}</p>
          {usable.length === 0 && dests.isSuccess && <p role="note" style={{ ...dim, color: "var(--c-am)", margin: 0 }}>{t("coolifyCleanup.leftovers.noDestination")}</p>}
          {usable.length > 1 && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, minWidth: 0 }}>
              <span>{t("coolifyCleanup.leftovers.destination")}</span>
              <NativeSelect value={destinationId} onChange={(e) => setPicked(e.target.value)} style={{ minHeight: 44, maxWidth: "100%" }}>
                {usable.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          <Btn variant="danger" disabled={!online || !destinationId || remove.isPending} loading={remove.isPending} onClick={onRemove} style={{ minHeight: 44, alignSelf: "flex-start" }}>
            {t("coolifyCleanup.leftovers.button")}
          </Btn>
        </>
      )}
      {remove.error && <p role="alert" style={{ color: "var(--c-r)", fontSize: 12.5, margin: 0 }}>{t(cleanupErrorKey(remove.error))}</p>}
    </section>
  );
}
