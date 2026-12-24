"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2 } from "lucide-react";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { ActivitySpinner, Btn, LinkBtn, SectionCard } from "../ui";
import { formatDuration } from "../../lib/import";
import { blockingChecks, campaignReportHref, codeText, secondsUntil, timerEndOf } from "../../lib/migration-run";
import { nextHeadingKey, siteCounts } from "../../lib/inplace-run";
import type { MigrationRunStepKey, MigrationRunStepView, MigrationRunView } from "../../lib/types";
import { AgentSessionReconnect } from "./agent-session-reconnect";
import { GateChecks } from "./gate-checks";
import { GiveBackButton } from "./give-back";
import { InPlaceApproval } from "./in-place-approval";
import { useRunInPlace } from "./in-place-card";
import { RunConsentPanel, useRunConsent } from "./run-consent";
import { OperatorTools } from "./operator-tools";
import { SourceSessionForm } from "./source-session-card";
import { useRunPlumbing } from "./use-run-actions";
import { useStartRun } from "./run-actions";
import { SponsorThanks } from "../sponsor-thanks";

/** Re-render once a second while a countdown is shown. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** The finished move: what was moved, in one sentence, and the one thing to do next (bring the next server). */
function DoneBody({ run }: { run: MigrationRunView }) {
  const t = useT();
  const takeover = useRunInPlace(run);
  const sites = takeover.data ? siteCounts(takeover.data.items).certified : 0;
  return (
    <div data-testid="in-place-done" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5 }}>{sites === 1 ? t("inPlaceRun.done.bodyOne") : sites > 0 ? t("inPlaceRun.done.body", { sites }) : t("inPlaceRun.done.bodyNoSites")}</p>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
        <LinkBtn href="/import/move-off-coolify">{t("inPlaceRun.done.another")}</LinkBtn>
        {run.campaign && (
          <LinkBtn href={campaignReportHref(run.campaign)} variant="ghost">
            {t("inPlaceRun.done.campaign")}
          </LinkBtn>
        )}
      </div>
      <SponsorThanks subject={`run:${run.id}`} />
    </div>
  );
}

/**
 * The test re-reads Coolify through the run's own session and needs the owner's consent for that session: the card to give it, right here.
 * A step that stopped only for want of that consent is tried again the moment it is given, so Allow is the one click (no separate Try again).
 */
function InPlaceConsent({ run, retryStep }: { run: MigrationRunView; retryStep?: MigrationRunStepKey }) {
  const q = useRunConsent(run, { enabled: true });
  const { adopt, onError } = useRunPlumbing(run.id);
  const retry = useMutation({ mutationFn: (key: MigrationRunStepKey) => api.retryMigrationRunStep(run.id, key), onSuccess: adopt, onError });
  return (
    <RunConsentPanel
      run={run}
      consent={q.data}
      onChanged={(granted) => {
        void q.refetch();
        if (granted && retryStep && !retry.isPending) retry.mutate(retryStep);
      }}
    />
  );
}

/**
 * The one card of an in-place run page: what is happening now or what is needed from the owner, in one heading, one sentence and at most
 * one primary button (Try again, Take over, Resume). Giving Coolify back is always the quiet second button. The technical kind label
 * and "since" are not drawn: the step list above already says where the run is.
 */
export function InPlaceNextCard({ run }: { run: MigrationRunView }) {
  const t = useT();
  const na = run.nextAction;
  const { adopt, onError } = useRunPlumbing(run.id);
  const takeover = useRunInPlace(run);
  const step: MigrationRunStepView | undefined = na.stepKey ? run.steps.find((s) => s.key === na.stepKey) : undefined;
  const now = useNow(na.kind === "timer");
  const resume = useMutation({ mutationFn: () => api.resumeMigrationRun(run.id), onSuccess: adopt, onError });
  const retry = useMutation({ mutationFn: () => api.retryMigrationRunStep(run.id, step!.key), onSuccess: adopt, onError });
  const left = na.kind === "timer" ? secondsUntil(timerEndOf(na, step?.notBefore), now) : null;
  const done = run.status === "COMPLETED";
  const ended = ["ABORTED", "ROLLED_BACK", "REVERSED"].includes(run.status);
  const switched = takeover.data?.status === "SWAPPING" || takeover.data?.status === "SWAPPED" || takeover.data?.status === "VERIFIED";
  const heading = t(nextHeadingKey(na.kind, na.stepKey, run.status));
  const queued = run.status === "QUEUED";
  const busy = !queued && (na.kind === "engine" || (na.kind === "none" && run.status === "RUNNING"));
  const { onStart, pending: starting } = useStartRun(run);
  const serverHref = `/servers/${run.targetServerId}`;
  // a step that failed because the run's Coolify session ended, or its consent for secret values is missing: the way to fix it is on this card
  const failedCode = na.kind === "failed" ? (na.code ?? "") : "";
  const needsSession = failedCode.endsWith("inplace-carry-session");
  // a wait or a failure that says the consent for secret values is missing (the import, its settings carry, the test) is fixed by the same card;
  // so is the settings carry that could not read the scheduled task commands (its sentence asks for that consent)
  const needsConsent = failedCode.endsWith("inplace-carry-consent") || failedCode.endsWith("settings-tasks-unreadable") || ((na.kind === "gate" || na.kind === "operator" || na.kind === "failed") && typeof na.code === "string" && na.code.endsWith("consent-required"));

  return (
    <SectionCard style={{ marginBottom: 0 }}>
      <div aria-live="polite" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {busy ? <ActivitySpinner size={14} /> : done ? <CheckCircle2 size={18} color="var(--c-g)" aria-hidden style={{ flexShrink: 0 }} /> : null}
          <h2 data-testid="in-place-next-heading" style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{heading}</h2>
        </div>

        {done && <DoneBody run={run} />}

        {!done && !ended && (
          <>
            {queued && (
              <>
                <p data-testid="in-place-ready" style={{ margin: 0, fontSize: 14, lineHeight: 1.5 }}>{t("inPlaceRun.next.readyBody")}</p>
                {run.allowed.start && (
                  <div>
                    <Btn onClick={onStart} loading={starting}>{t("inPlaceRun.next.start")}</Btn>
                  </div>
                )}
              </>
            )}

            {!queued && (na.kind === "engine" || na.kind === "none") && (
              <>
                <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, wordBreak: "break-word" }}>{codeText(t, na.code, na.params)}</p>
                <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t("inPlaceRun.next.waitNote")}</p>
              </>
            )}

            {na.kind === "timer" && (
              <>
                <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5 }}>{t("inPlaceRun.next.timerNote")}</p>
                {left !== null && (
                  <div role="timer" style={{ fontSize: 13, color: "var(--c-tx2)" }}>
                    {left > 0 ? t("migrationRun.next.timerLeft", { time: formatDuration(left) ?? "0 s" }) : t("migrationRun.next.timerDue")}
                  </div>
                )}
              </>
            )}

            {na.kind === "operator" && step && <OperatorTools runId={run.id} step={step} attest={na.attest} offersCommand={na.offersCommand} runnerIsHostLoop={run.options.sourceRunner === "coolify-host-loop"} />}

            {na.kind === "approval" && na.turn && (
              <p role="note" data-testid="in-place-swap-turn" style={{ margin: 0, fontSize: 14, lineHeight: 1.5, wordBreak: "break-word" }}>
                {t(na.turn.stopped ? "migrationRun.campaignRun.swapBlockedBy" : "migrationRun.campaignRun.swapWaitsFor", { name: na.turn.serverName ?? t("migrationRun.campaignRun.swapOtherServer") })}{" "}
                <Link href={`/import/runs/${na.turn.runId}`} className="tg-link" style={{ fontWeight: 600 }}>
                  {t("migrationRun.campaignRun.openRun")}
                </Link>
              </p>
            )}
            {na.kind === "approval" && !na.turn && step && na.approval && <InPlaceApproval key={step.key} run={run} stepKey={step.key} binding={na.approval} gate={step.gate} />}

            {na.kind === "gate" && step && (
              <>
                <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, wordBreak: "break-word" }}>{codeText(t, na.code, na.params)}</p>
                <GateChecks checks={blockingChecks(step.gate)} hideInputLinks inPlaceServerHref={serverHref} />
                {step.allowed.retry && (
                  <div>
                    <Btn onClick={() => retry.mutate()} loading={retry.isPending}>{t("migrationRun.next.recheck")}</Btn>
                  </div>
                )}
              </>
            )}

            {run.allowed.sourceSession && (na.kind === "session" || needsSession || (run.sourceSession != null && run.sourceSession.state !== "active")) && (run.sourceSession?.viaAgent === true && !run.dryRun ? <AgentSessionReconnect runId={run.id} /> : <SourceSessionForm runId={run.id} />)}
            {needsConsent && <InPlaceConsent run={run} {...(failedCode && step && step.allowed.retry ? { retryStep: step.key } : {})} />}

            {na.kind === "paused" && run.allowed.resume && (
              <div>
                <Btn onClick={() => resume.mutate()} loading={resume.isPending}>{t("migrationRun.actions.resume")}</Btn>
              </div>
            )}

            {na.kind === "failed" && (
              <>
                {step?.lastError && <p role="alert" style={{ margin: 0, fontSize: 14, color: "var(--c-r)", lineHeight: 1.5, wordBreak: "break-word" }}>{codeText(t, step.lastError, step.lastErrorParams)}</p>}
                {step?.gate && blockingChecks(step.gate).length > 0 && <GateChecks checks={blockingChecks(step.gate)} hideInputLinks inPlaceServerHref={serverHref} />}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {step?.allowed.retry && <Btn onClick={() => retry.mutate()} loading={retry.isPending}>{t(step.key === "DEPLOY_DARK" ? "inPlaceRun.next.testAgain" : "inPlaceRun.next.retry")}</Btn>}
                  <GiveBackButton run={run} />
                </div>
                {takeover.data && <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t(switched ? "inPlaceRun.next.failedHintSwitched" : "inPlaceRun.next.failedHintSafe")}</p>}
              </>
            )}
          </>
        )}
      </div>
    </SectionCard>
  );
}
