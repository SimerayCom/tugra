"use client";

import { useContext, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import type { FleetJob } from "../lib/types";
import { Btn } from "./ui";

/**
 * Stops a background run. Asks in place, because the run is often shown in a window of its own. Shown only while servers still wait: the
 * ones at work always finish.
 */
export function StopRun<R>({ job }: { job: FleetJob<R> }) {
  const t = useT();
  const qc = useContext(QueryClientContext);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = job.finishedAt ? 0 : job.items.filter((i) => i.state === "pending").length;
  if (waiting === 0) return null;

  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      if (job.kind === "bulk-command") {
        await api.stopBulk(job.id);
        await qc?.invalidateQueries({ queryKey: ["bulk", job.id] });
      } else {
        const stopped = await api.stopFleetJob(job.id);
        // a read that left before the stop must not bring the old state back
        await qc?.cancelQueries({ queryKey: ["fleet-job", job.id] });
        qc?.setQueryData(["fleet-job", job.id], stopped);
        void qc?.invalidateQueries({ queryKey: ["fleet-jobs"] });
      }
      setAsking(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="group" aria-label={t("progressRun.stopTitle")} style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
      {asking && (
        <p role="status" style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-tx2)", margin: 0 }}>
          <strong>{t("progressRun.stopTitle")}</strong> {t("progressRun.stopBody", { n: waiting })}
        </p>
      )}
      {error && <p role="alert" style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-r)", margin: 0, overflowWrap: "anywhere" }}>{t("progressRun.stopFailed", { error })}</p>}
      {asking ? (
        <>
          <Btn variant="ghost" type="button" onClick={() => { setAsking(false); setError(null); }} disabled={busy}>{t("progressRun.stopKeep")}</Btn>
          <Btn variant="danger" type="button" onClick={() => void stop()} loading={busy} disabled={busy}>{t("progressRun.stopConfirm")}</Btn>
        </>
      ) : (
        <Btn variant="dangerGhost" type="button" onClick={() => setAsking(true)}>{t("progressRun.stop")}</Btn>
      )}
    </div>
  );
}
