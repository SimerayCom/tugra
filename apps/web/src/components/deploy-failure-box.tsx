"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, CircleHelp } from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { failureFix, failureTextKey, type FailureAppFacts } from "../lib/deploy-failure";
import type { DeploymentFailure } from "../lib/types";
import { Skeleton } from "./skeleton";
import { Btn } from "./ui";

const sub: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", margin: "0 0 4px" };
const body: React.CSSProperties = { fontSize: 13, lineHeight: 1.5, color: "var(--c-tx)", margin: 0 };

/**
 * Why a deployment failed, above its raw log: the cause in one sentence, the lines that show it, what to do, one primary button, and which
 * version is serving now. A cause the log only points at is called probable; one nobody knows is said to be unknown.
 */
export function DeployFailureBox({
  app,
  depId,
  locked,
  lockTitle,
  redeploying,
  rollingBack,
  onRedeploy,
  onRollback,
  onJump,
  logHref,
}: {
  app: FailureAppFacts;
  depId: string;
  /** Deploys are paused (the app is being moved). */
  locked: boolean;
  lockTitle?: string;
  redeploying: boolean;
  rollingBack: boolean;
  onRedeploy: () => void;
  onRollback: (deploymentId: string) => void;
  /** Show a line of the log on this page; without it a quoted line links to `logHref`. */
  onJump?: (line: number) => void;
  logHref?: string;
}) {
  const t = useT();
  const router = useRouter();
  const q = useQuery({
    queryKey: ["deployment-failure", app.id, depId],
    queryFn: () => api.getDeploymentFailure(app.id, depId),
    // what serves is only known once the server was looked at after the deploy ended: about a minute, or when the server is back
    refetchInterval: (x) => (x.state.data?.serving === "offline" ? 60_000 : x.state.data?.serving === "unknown" && x.state.dataUpdateCount < 12 ? 20_000 : false),
    retry: 1,
  });
  const analyze = useMutation({ mutationFn: () => api.analyzeDeployment(app.id, depId) });

  if (q.isPending) {
    return (
      <section aria-busy="true" data-testid="deploy-failure" style={frame("var(--c-bd)")}>
        <span role="status" className="sr-only">{t("apps.depFailLoading")}</span>
        <Skeleton width="min(280px, 80%)" height={18} />
        <Skeleton height={56} />
        <Skeleton width="min(180px, 60%)" height={36} />
      </section>
    );
  }
  if (!q.data) {
    // the log was not looked at: nothing is said about it
    return (
      <section role="alert" data-testid="deploy-failure" style={frame("var(--c-am)")}>
        <p style={body}>{t("apps.depFailLoadError")}</p>
        <div className="dep-fail-actions">
          <Btn style={{ minHeight: 36 }} loading={redeploying} disabled={locked} title={locked ? lockTitle : undefined} onClick={onRedeploy}>{t("apps.redeploy")}</Btn>
          <Btn style={{ minHeight: 36 }} variant="ghost" loading={q.isFetching} onClick={() => q.refetch()}>{t("apps.depFailRetry")}</Btn>
        </div>
      </section>
    );
  }
  const f: DeploymentFailure = q.data;
  const key = failureTextKey(f);
  const vars = { name: f.variable ?? "" };
  const cause = t(f.code === "missing_env" && f.variable ? "apps.depWhy_missing_env_named" : `apps.depWhy_${key}`, vars);
  const fix = failureFix(f.code, app);
  const color = f.code ? "var(--c-r)" : "var(--c-am)";
  const Icon = f.code ? AlertTriangle : CircleHelp;
  const steps = [t(`apps.depDo_${key}_1`), ...(f.code && key !== "interrupted" ? [t(`apps.depDo_${key}_2`)] : [])];
  const aiText = analyze.data?.analysis ?? (analyze.isError ? (analyze.error as Error).message || t("apps.aiFailed") : null);
  const servingDown = f.serving === "down";
  const wide: React.CSSProperties = { minHeight: 36 };

  return (
    <section aria-labelledby={`dep-fail-${depId}`} data-testid="deploy-failure" style={frame(color)}>
      <div>
        <h2 id={`dep-fail-${depId}`} style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 0 4px", fontSize: 15, fontWeight: 700, color: "var(--c-tx)" }}>
          <Icon size={17} color={color} aria-hidden style={{ flexShrink: 0 }} />
          {f.code ? t(f.certain ? "apps.depFailTitle" : "apps.depFailTitleProbably") : t("apps.depFailTitleUnknown")}
        </h2>
        <p style={body}>{f.code && !f.certain ? t("apps.depFailProbably", { cause }) : cause}</p>
      </div>

      {f.excerpt.length > 0 && (
        <div>
          <h3 style={sub}>{t(f.code ? "apps.depFailWhy" : "apps.depFailLastLines")}</h3>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 }}>
            {f.excerpt.map((e, i) => (
              <li key={i} style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "5px 8px" }}>
                <code className="mono" style={{ flex: "1 1 220px", minWidth: 0, fontSize: 12, color: "var(--c-tx2)", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{e.text}</code>
                {e.line != null && onJump && (
                  <button type="button" onClick={() => onJump(e.line!)} className="tg-link" style={{ background: "none", border: "none", padding: 0, font: "inherit", fontSize: 12, color: "var(--c-lapis)", cursor: "pointer", whiteSpace: "nowrap" }}>
                    {t("apps.depFailJump", { n: e.line })}
                  </button>
                )}
                {e.line != null && !onJump && logHref && (
                  <Link href={`${logHref}#L${e.line}`} className="tg-link" style={{ fontSize: 12, whiteSpace: "nowrap" }}>{t("apps.depFailJump", { n: e.line })}</Link>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3 style={sub}>{t("apps.depFailDo")}</h3>
        <ol style={{ ...body, paddingLeft: 18, display: "grid", gap: 2 }}>
          {steps.map((s) => <li key={s}>{s}</li>)}
        </ol>
      </div>

      <div className="dep-fail-actions">
        {fix && <Btn style={wide} onClick={() => router.push(fix.href)}>{t(fix.labelKey)}</Btn>}
        <Btn style={wide} variant={fix ? "ghost" : "primary"} loading={redeploying} disabled={locked} title={locked ? lockTitle : undefined} onClick={onRedeploy}>{t("apps.redeploy")}</Btn>
        {f.rollback && (
          <Btn style={wide} variant="ghost" loading={rollingBack} disabled={locked} title={locked ? lockTitle : undefined} onClick={() => onRollback(f.rollback!.id)}>
            {f.rollback.commitSha ? t("apps.depFailRollback", { sha: f.rollback.commitSha.slice(0, 7) }) : t("apps.depFailRollbackPrevious")}
          </Btn>
        )}
        <Btn style={wide} variant="ghost" loading={analyze.isPending} onClick={() => analyze.mutate()}>{analyze.isPending ? t("apps.analyzing") : t("apps.analyzeAi")}</Btn>
      </div>

      <div style={{ borderTop: "1px solid var(--c-bd)", paddingTop: 10 }}>
        <h3 style={sub}>{t("apps.depFailServing")}</h3>
        <p role="status" style={{ ...body, color: servingDown ? "var(--c-r)" : "var(--c-tx)", fontWeight: servingDown ? 600 : 400 }}>{t(`apps.depServing_${f.serving}`)}</p>
        {f.noRollback && f.noRollback !== "serving" && <p style={{ ...body, fontSize: 12, color: "var(--c-tx3)", marginTop: 2 }}>{t(`apps.depNoRollback_${f.noRollback}`)}</p>}
      </div>

      {aiText && (
        <div role="status" style={{ padding: "10px 12px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)" }}>
          <div style={sub}>{t(analyze.isError ? "apps.aiFailed" : "apps.aiAnalysis")}</div>
          <p style={{ ...body, fontSize: 12.5, color: "var(--c-tx2)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{aiText}</p>
        </div>
      )}
    </section>
  );
}

function frame(edge: string): React.CSSProperties {
  return { display: "grid", gap: 14, marginBottom: 14, padding: "14px 16px", border: "1px solid var(--c-bd)", borderLeft: `3px solid ${edge}`, borderRadius: "var(--r1)", background: "var(--c-sb)" };
}
