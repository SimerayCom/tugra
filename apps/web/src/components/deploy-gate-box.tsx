"use client";

import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { useT } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format-time";
import { advisoryUrl } from "../lib/image-scan";
import type { DeployGateView, GatedDeployment, GateWait } from "../lib/types";
import { useConfirm } from "./confirm";
import { Btn } from "./ui";

export const deployGateKey = (appId: string) => ["app", appId, "deploy-gate"];

/** One line per thing a deployment waits for. */
function waitText(t: ReturnType<typeof useT>, w: GateWait): string {
  if (w.code === "tests" || w.code === "freeze") return w.until ? t(`deployGate.wait_${w.code}`, { until: formatDateTime(w.until) }) : t(`deployGate.wait_${w.code}Open`);
  return t(`deployGate.wait_${w.code}`);
}

/** Why a queued deployment does not start yet, in the list of deployments and on its own page. */
export function GateWaitNote({ waits, compact }: { waits: GateWait[] | null | undefined; compact?: boolean }) {
  const t = useT();
  if (!waits?.length) return null;
  return (
    <span role="status" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-am)", flexBasis: compact ? "100%" : undefined }}>
      <Clock size={compact ? 11 : 13} aria-hidden style={{ flexShrink: 0 }} />
      {waits.map((w) => waitText(t, w)).join(" · ")}
    </span>
  );
}

/**
 * The new version that waits at the app's gate, or was stopped there: what is missing, and the one button that helps. On the page of a deployment
 * (`only`) it speaks of that deployment alone. Renders nothing while nothing waits.
 */
export function DeployGateBox({ appId, canDeploy, canConfigure, locked, only }: { appId: string; canDeploy: boolean; canConfigure: boolean; locked?: boolean; only?: string }) {
  const { data } = useQuery({
    queryKey: deployGateKey(appId),
    queryFn: () => api.getDeployGate(appId),
    // an app without a gate is not asked again
    refetchInterval: (q) => (q.state.data && (q.state.data.deployments.length || isOn(q.state.data)) ? 5000 : false),
  });
  const shown = (data?.deployments ?? []).filter((d) => !only || d.deploymentId === only);
  const newest = shown.filter(asksApproval).at(-1); // one primary button: an older one is seldom what is wanted
  return shown.map((d) => <Gated key={d.deploymentId} leads={d === newest} appId={appId} d={d} canDeploy={canDeploy && !locked} canConfigure={canConfigure && !locked} linked={!only} />);
}

/** What is approved is the commit on the screen, so it has to be known first. */
const asksApproval = (d: GatedDeployment): boolean => d.waits.some((w) => w.code === "approval") && !d.waits.some((w) => w.code === "commit");
const isOn = (v: DeployGateView): boolean => v.settings.approval || !!v.settings.testProfileId || v.settings.freezes.length > 0 || !!v.settings.scan;

const GAPS = ["off", "unsupported", "unreadable", "uncovered", "no_list", "too_many", "no_packages"];

/** What was found in the image of a stopped version, and what could not be judged. */
function Found({ scan }: { scan: NonNullable<GatedDeployment["scan"]> }) {
  const t = useT();
  const gaps = scan.gaps.filter((g) => GAPS.includes(g)); // a newer hub may know more
  return (
    <>
      {gaps.length > 0 && (
        <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
          {gaps.map((g) => <li key={g}>{t(`deployGate.gap_${g}`)}</li>)}
        </ul>
      )}
      {scan.findings.length > 0 && (
        <details>
          <summary style={{ cursor: "pointer", minHeight: 24 }}>{t("deployGate.found", { n: scan.total })}</summary>
          <ul style={{ margin: "6px 0", padding: 0, listStyle: "none", display: "grid", gap: 4, maxHeight: 260, overflowY: "auto" }}>
            {scan.findings.map((f, i) => {
              const url = advisoryUrl(f.id);
              return (
                <li key={`${i}:${f.id}`} style={{ overflowWrap: "anywhere" }}>
                  <span style={{ fontWeight: 600 }}>{t(`imageScan.${f.severity}`)}</span>{" "}
                  {url ? <a href={url} target="_blank" rel="noreferrer noopener" style={{ textDecoration: "underline" }}>{f.id}</a> : f.id}{" "}
                  <span className="mono">{f.pkg} {f.version}</span>
                  {f.fixed && <> · {t("deployGate.fixedIn", { version: f.fixed })}</>}
                </li>
              );
            })}
            {scan.total > scan.findings.length && <li>{t("deployGate.foundMore", { n: scan.total - scan.findings.length })}</li>}
          </ul>
        </details>
      )}
    </>
  );
}

function Gated({ appId, d, canDeploy, canConfigure, linked, leads }: { appId: string; d: GatedDeployment; canDeploy: boolean; canConfigure: boolean; linked: boolean; leads: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const done = (v: DeployGateView) => {
    qc.setQueryData(deployGateKey(appId), v);
    void qc.invalidateQueries({ queryKey: ["deployments", appId] });
    void qc.invalidateQueries({ queryKey: ["deployment", appId] });
  };
  const onError = () => void qc.invalidateQueries({ queryKey: deployGateKey(appId) });
  const approve = useMutation({ mutationFn: () => api.approveDeployment(appId, d.deploymentId, { target: d.target, commit: d.commit }), onSuccess: done, onError, meta: { successMessage: t("deployGate.approved") } });
  const anyway = useMutation({ mutationFn: () => api.deployAnyway(appId, d.deploymentId), onSuccess: done, onError, meta: { successMessage: t("deployGate.anywayStarted") } });
  const busy = approve.isPending || anyway.isPending;
  const error = approve.error ?? anyway.error;
  const color = d.state === "stopped" ? "var(--c-r)" : "var(--c-am)";
  return (
    <section aria-label={t(`deployGate.${d.state}Title`)} style={{ margin: "14px 0", padding: "12px 14px", border: "1px solid var(--c-bd)", borderLeft: `3px solid ${color}`, borderRadius: "var(--r1)", background: "var(--c-sb)", display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      <div style={{ flex: 1, minWidth: 220, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" }}>
        <div style={{ fontWeight: 600, color: "var(--c-tx)" }}>{t(`deployGate.${d.state}Title`)}</div>
        {d.stopped && <div>{t(`deployGate.stopped_${d.stopped}`)} {t("deployGate.stillRuns")}</div>}
        {d.scan && <Found scan={d.scan} />}
        {d.waits.length > 0 && (
          <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {d.waits.map((w) => <li key={w.code}>{waitText(t, w)}</li>)}
          </ul>
        )}
        {d.state === "waiting" && d.commitState === "unknown" && <div>{t("deployGate.commitUnknown")}</div>}
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12, color: "var(--c-tx3)" }}>
          {d.commit && <span className="mono" title={d.commit}>{t("deployGate.commit", { commit: d.commit.slice(0, 7) })}</span>}
          {d.approved && <span>{t("deployGate.approved")}</span>}
          {d.run && <Link href={`/test-runs/${d.run.id}`} style={{ textDecoration: "underline" }}>{t("deployGate.openRun")}</Link>}
          {linked && <Link href={`/apps/${appId}/deployments/${d.deploymentId}`} style={{ textDecoration: "underline" }}>{t("deployGate.openDeployment")}</Link>}
        </div>
        {error && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{error instanceof ApiError && error.code === "deploy_gate_changed" ? t("deployGate.changed") : (error as Error).message}</div>}
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {canDeploy && canConfigure && (
          <Btn variant="ghost" loading={anyway.isPending} disabled={busy} onClick={async () => { if (await confirm({ body: t("deployGate.anywayConfirm"), danger: true, confirmLabel: t("deployGate.anyway") })) anyway.mutate(); }}>
            {t("deployGate.anyway")}
          </Btn>
        )}
        {canDeploy && asksApproval(d) && <Btn variant={leads ? "primary" : "ghost"} loading={approve.isPending} disabled={busy} onClick={() => approve.mutate()}>{t("deployGate.approve")}</Btn>}
      </div>
    </section>
  );
}
