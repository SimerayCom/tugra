"use client";

import React, { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useT } from "../../../i18n/provider";
import { Badge, Btn, Card } from "../../../components/ui";
import { Field, Select, useSaveFeedback } from "../../../components/form";
import { useToast } from "../../../components/toast";
import { relativeTime } from "../../../lib/fleet";
import {
  failureMessage,
  formatElapsed,
  updateSteps,
  useUpdateStream,
  type UpdatePhase,
  type UpdateStepId,
  type UpdateStepState,
} from "../../../hooks/useUpdateStream";
import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react";
import { InFlightList } from "../../../components/in-flight-list";
import { UpdateAnywayDialog } from "../../../components/update-anyway-dialog";
import { heldSummary } from "../../../lib/in-flight";
import type { InFlightItem, InstanceUpdaterStatus } from "../../../lib/types";

const WORKING: UpdatePhase[] = ["starting", "queued", "pulling", "recreating", "reconnecting"];

const STEP_LABEL: Record<UpdateStepId, string> = {
  queued: "settings.updateStepQueued",
  pulling: "settings.updateStepPulling",
  recreating: "settings.updateStepRecreating",
  reconnecting: "settings.updateStepReconnecting",
};
const STEP_STATE_LABEL: Record<UpdateStepState, string> = {
  pending: "settings.updateStepPending",
  active: "settings.updateStepActive",
  done: "settings.updateStepDone",
  failed: "settings.updateStepFailed",
};

/** Ticks once a second while `running`; freezes at `endedAt` once the run finishes. */
/** The channel "Automatic" resolves to for a running build: a prerelease (0.1.0-beta.N, rc, dev) follows Beta,
 *  a release follows Stable — the same rule the hub applies (@tugra/shared autoUpdateChannel). Unknown → beta. */
export function autoChannelFor(current: string | null | undefined): "stable" | "beta" {
  if (!current) return "beta";
  return /^v?\d+\.\d+\.\d+(?:\+|$)/.test(current.trim()) ? "stable" : "beta";
}

function useElapsed(startedAt: number | null, endedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt == null || endedAt != null) return;
    setNow(Date.now());
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [startedAt, endedAt]);
  if (startedAt == null) return 0;
  return (endedAt ?? now) - startedAt;
}

function StepMark({ state, label }: { state: UpdateStepState; label: string }) {
  const common = { size: 18, "aria-hidden": true as const, style: { flexShrink: 0 } };
  return (
    <span role="img" aria-label={label} style={{ display: "inline-flex" }}>
      {state === "done" ? (
        <CheckCircle2 {...common} style={{ ...common.style, color: "var(--c-g)" }} />
      ) : state === "failed" ? (
        <XCircle {...common} style={{ ...common.style, color: "var(--c-r)" }} />
      ) : state === "active" ? (
        <Loader2 {...common} className="tg-upd-spin" style={{ ...common.style, color: "var(--c-a)" }} />
      ) : (
        <Circle {...common} style={{ ...common.style, color: "var(--c-tx3)" }} />
      )}
    </span>
  );
}

/**
 * Why the run failed: the disk shortfall with its numbers and remedy, or the cause the update helper reported; the generic text
 * only when it reported none. A recovery_required stack keeps its own (manual recovery) message.
 */
function FailureText({ upd }: { upd: ReturnType<typeof useUpdateStream> }) {
  const t = useT();
  const m = upd.phase === "recovery_required" ? { key: upd.messageKey } : failureMessage(upd.failure, upd.messageKey);
  return (
    <span data-testid="update-failure" data-code={upd.failure?.code ?? ""} style={{ fontSize: 12, color: "var(--c-r)", overflowWrap: "anywhere" }}>
      {t(m.key, "params" in m ? m.params : undefined)}
    </span>
  );
}

/**
 * The visible "Update now" run: a 4-step stepper (Queued → Pulling → Recreating → Reconnecting), an
 * indeterminate bar while working, elapsed time and the target version. Steps wrap/stack on narrow widths.
 */
function UpdateProgress({ upd }: { upd: ReturnType<typeof useUpdateStream> }) {
  const t = useT();
  const working = WORKING.includes(upd.phase);
  const failed = upd.phase === "failed" || upd.phase === "recovery_required";
  const elapsed = useElapsed(upd.startedAt, upd.endedAt);
  const steps = updateSteps(upd.phase, upd.failedStep);
  // The hub is recreated during step 3, dropping the stream: say so rather than look frozen.
  const hubRestarting = working && (upd.phase === "recreating" || upd.phase === "reconnecting");
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="update-progress"
      style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12, margin: "0 0 14px", display: "flex", flexDirection: "column", gap: 10 }}
    >
      <style>{`
        @keyframes tg-upd-slide { 0% { left: -40%; } 100% { left: 100%; } }
        .tg-upd-spin { animation: spin 0.9s linear infinite; }
        .tg-upd-bar > span { animation: tg-upd-slide 1.4s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .tg-upd-spin, .tg-upd-bar > span { animation-duration: 4s; } }
      `}</style>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", fontSize: 12, color: "var(--c-tx2)" }}>
        <span>{upd.target ? t("settings.updateTarget", { version: upd.target }) : t("settings.updateStarting")}</span>
        <span data-testid="update-elapsed">{t("settings.updateElapsed", { time: formatElapsed(elapsed) })}</span>
      </div>
      {working && (
        <div className="tg-upd-bar" aria-hidden style={{ position: "relative", height: 4, borderRadius: 2, background: "var(--c-bd)", overflow: "hidden" }}>
          <span style={{ position: "absolute", top: 0, bottom: 0, width: "40%", borderRadius: 2, background: "var(--c-run)" }} />
        </div>
      )}
      <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
        {steps.map((s) => (
          <li key={s.id} data-step={s.id} data-state={s.state} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
            <StepMark state={s.state} label={t(STEP_STATE_LABEL[s.state])} />
            <span style={{ minWidth: 0 }}>
              <span style={{ color: s.state === "failed" ? "var(--c-r)" : s.state === "pending" ? "var(--c-tx3)" : "var(--c-tx)", fontWeight: s.state === "active" ? 600 : 400 }}>
                {t(STEP_LABEL[s.id])}
              </span>
              {s.id === "recreating" && s.state === "active" && hubRestarting && (
                <span style={{ display: "block", fontSize: 11, color: "var(--c-tx3)" }}>{t("settings.updateHubRestarting")}</span>
              )}
            </span>
          </li>
        ))}
      </ol>
      {upd.phase === "done" && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ fontSize: 13, color: "var(--c-g)" }}>{t("settings.updatedTo", { version: upd.target ?? "" })}</span>
          <Btn onClick={() => window.location.reload()}>{t("settings.updateReload")}</Btn>
          <span style={{ fontSize: 12, color: "var(--c-tx3)", flexBasis: "100%" }}>{t("settings.updateReloadHint")}</span>
        </div>
      )}
      {failed && upd.messageKey && <FailureText upd={upd} />}
    </div>
  );
}

const KNOWN_REASONS = new Set([
  "checks_disabled",
  "no_local_agent",
  "agent_offline",
  "no_capability",
  "probe_failed",
  "update_in_progress",
  "no_digest",
  "pull_failed",
  "version_mismatch",
  "no_updater_container",
  "no_checkout_path",
  "helper_start_failed",
  "helper_failed",
  "recreate_not_applied",
  "not_running",
  "recovery_required",
  "half_update",
  "stack_mismatch",
  "refresh_running",
  "lock_busy",
  "waiting_for_old_updater",
  "agent_error",
]);

/** The sentence for a machine reason code from the hub (an unknown code, e.g. from a newer hub, gets the generic one). */
function reasonText(t: ReturnType<typeof useT>, reason: string | null | undefined): string {
  return t(reason && KNOWN_REASONS.has(reason) ? `settings.updaterReason_${reason}` : "settings.updaterReason_unknown");
}

/** "in about 12 min" / "in about 2 h" until a future ISO time (never a made-up precision). */
function retryWhen(t: ReturnType<typeof useT>, iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms < 60_000) return t("settings.updaterRetryNow");
  const min = Math.ceil(ms / 60_000);
  return min < 120 ? t("settings.updaterRetryMinutes", { n: min }) : t("settings.updaterRetryHours", { n: Math.ceil(min / 60) });
}

/**
 * The update helper (tugra-updater): its version, whether it lags the hub, what the hub is doing about it and, when it
 * failed, why. "Refresh the update helper" starts the same converge the hub runs by itself; the card then follows it
 * (the hub's own steps - no percentages, none are known) and says how it ended.
 */
function UpdaterPanel({ updater, updateRunning }: { updater: InstanceUpdaterStatus; updateRunning: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const refresh = useMutation({
    mutationFn: () => api.refreshInstanceUpdater(),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["instanceUpdate"] });
      if (res.status === "current") toast(t("settings.updaterRefreshCurrentToast"), "success");
      else if (res.status === "in-progress") toast(t("settings.updaterRefreshInProgressToast"), "info");
      else if (res.status === "unavailable") toast(t("settings.updaterRefreshFailedToast", { reason: reasonText(t, res.updater.reason) }), "error");
    },
    onError: (e) => toast(e instanceof Error ? e.message : t("settings.updaterReason_unknown"), "error"),
  });
  const startedMs = updater.state === "refreshing" && updater.startedAt ? Date.parse(updater.startedAt) : NaN;
  const elapsed = useElapsed(Number.isFinite(startedMs) ? startedMs : null, null);
  // The refresh ended: say so once (the poll sees "refreshing" turn into "current").
  const prev = useRef(updater.state);
  const version = updater.version ?? "";
  useEffect(() => {
    if (prev.current === "refreshing" && updater.state === "current") toast(t("settings.updaterRefreshedToast", { version }), "success");
    prev.current = updater.state;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updater.state]);

  const refreshing = updater.state === "refreshing";
  const failed = updater.state === "failed";
  const showNote = updater.behind || !!updater.reason;
  if (!updater.version && !updater.reason) return null;
  const badgeLabel = refreshing ? "settings.updaterRefreshing" : failed ? "settings.updaterFailed" : updater.behind ? "settings.updaterBehind" : "settings.updaterCurrent";
  const gaveUp = failed && !updater.nextAttemptAt;
  return (
    <>
      <div data-testid="updater-status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", margin: "-4px 0 14px" }}>
        {updater.version && (
          <span style={{ fontSize: 13 }}>
            <span style={{ color: "var(--c-tx3)" }}>{t("settings.updaterVersion")}: </span>
            <code>{updater.version}</code>
          </span>
        )}
        {(updater.version || updater.behind) && <Badge tone={failed ? "danger" : updater.behind ? "warn" : "ok"}>{t(badgeLabel)}</Badge>}
        {updater.behind && !refreshing && !updateRunning && (
          <Btn variant="ghost" onClick={() => refresh.mutate()} loading={refresh.isPending} data-testid="updater-refresh">
            {t("settings.updaterRefreshBtn")}
          </Btn>
        )}
      </div>
      {showNote && (
        <div role="status" aria-live="polite" data-testid="updater-notice" data-state={updater.state} style={{ fontSize: 12, color: failed ? "var(--c-r)" : "var(--c-tx2)", margin: "-6px 0 14px", overflowWrap: "anywhere" }}>
          {refreshing ? (
            <>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Loader2 size={14} aria-hidden style={{ color: "var(--c-run)", animation: "spin 0.9s linear infinite" }} />
                <span data-testid="updater-step">{t(updater.step === "restarting" ? "settings.updaterStepRestarting" : "settings.updaterStepPreparing")}</span>
              </span>
              {Number.isFinite(startedMs) && <span style={{ display: "block", color: "var(--c-tx3)", marginTop: 2 }}>{t("settings.updaterElapsed", { time: formatElapsed(elapsed) })}</span>}
            </>
          ) : failed ? (
            <>
              <span>{t("settings.updaterFailedNote", { version, reason: reasonText(t, updater.reason) })}</span>
              <span data-testid="updater-attempts" style={{ display: "block", marginTop: 2 }}>
                {gaveUp
                  ? t("settings.updaterAttemptsGaveUp", { attempts: updater.attempts ?? 0 })
                  : updater.attempts && updater.nextAttemptAt
                    ? t("settings.updaterAttemptsRetry", { attempts: updater.attempts, max: updater.maxAttempts ?? 0, when: retryWhen(t, updater.nextAttemptAt) })
                    : t("settings.updaterAttemptsOnce")}
              </span>
              {updater.detail && (
                <span style={{ display: "block", marginTop: 2, color: "var(--c-tx3)" }}>
                  {t("settings.updaterDetail")}: <code data-testid="updater-detail">{updater.detail}</code>
                </span>
              )}
            </>
          ) : updater.reason ? (
            t("settings.updaterBehindWaitingNote", { version, reason: reasonText(t, updater.reason) })
          ) : (
            t("settings.updaterBehindNote", { version })
          )}
        </div>
      )}
    </>
  );
}

/**
 * Owner-only self-update panel: shows the running vs latest version, lets the owner pick a release
 * channel + toggle auto-update, and re-check on demand. Rendered for every settings visitor but returns
 * null unless the user owns the instance (the hub enforces the same guard). When an update is available, "Update now"
 * applies it in one click.
 */
export function UpdatesCard() {
  const t = useT();
  const qc = useQueryClient();
  const { user } = useAuth();
  const isOwner = !!user?.isInstanceOwner;

  const { data } = useQuery({
    queryKey: ["instanceUpdate"],
    queryFn: () => api.getInstanceUpdate(),
    enabled: isOwner,
    // Editable form seeded from `data`; a focus refetch mid-edit would clobber the selects.
    refetchOnWindowFocus: false,
    // A refresh of the update helper runs on the hub: follow it until it ends.
    refetchInterval: (q) => (q.state.data?.updater?.state === "refreshing" ? 3000 : false),
  });

  const [channel, setChannel] = useState("auto");
  const [autoUpdate, setAutoUpdate] = useState(false);
  // the agents' own rollout switch: "follow" (null on the hub) the hub's setting, "on" or "off"
  const [agentAuto, setAgentAuto] = useState<"follow" | "on" | "off">("follow");
  const loadedAgentAuto = useRef<"follow" | "on" | "off">("follow");
  // Seed the form ONCE from the first load. A "Check for updates" invalidates + refetches this query, so
  // re-seeding on every `data` change would silently discard the owner's unsaved channel/toggle edits.
  // The displayed status (current/latest/badge) reads from `data` directly, so it still refreshes live.
  const seeded = useRef(false);
  useEffect(() => {
    if (data && !seeded.current) {
      seeded.current = true;
      setChannel(data.channelSource === "auto" ? "auto" : data.channel);
      setAutoUpdate(data.autoUpdate);
      const a = data.agentAutoUpdate == null ? "follow" : data.agentAutoUpdate ? "on" : "off";
      setAgentAuto(a);
      loadedAgentAuto.current = a;
    }
  }, [data]);

  const toast = useToast();
  const saveFeedback = useSaveFeedback("settings.updateSaved");

  // `silent` = triggered internally (channel changed on save) — the owner didn't ask, so no result toast.
  const check = useMutation({
    mutationFn: (_silent: boolean) => api.checkInstanceUpdate(),
    onSuccess: (res, silent) => {
      qc.invalidateQueries({ queryKey: ["instanceUpdate"] });
      if (silent) return;
      // Never leave an unchanged badge silent: always say what the check found.
      if (res.lastCheckError) toast(t("settings.updateCheckFailedToast", { reason: res.lastCheckError }), "error");
      else if (res.updateAvailable && res.latest) toast(t("settings.updateCheckAvailableToast", { version: res.latest }), "info");
      else toast(t("settings.updateCheckUpToDateToast", { version: res.current }), "success");
    },
  });

  const save = useMutation({
    ...saveFeedback,
    mutationFn: () =>
      api.updateInstanceUpdate({
        autoUpdate,
        updateChannel: channel === "auto" ? null : channel === "beta" ? "beta" : "stable",
        // sent only when the owner changed it, so a save of the other settings never touches it
        ...(agentAuto !== loadedAgentAuto.current ? { agentAutoUpdate: agentAuto === "follow" ? null : agentAuto === "on" } : {}),
      }),
    onSuccess: (res) => {
      setChannel(res.channelSource === "auto" ? "auto" : res.channel);
      setAutoUpdate(res.autoUpdate);
      const a = res.agentAutoUpdate == null ? "follow" : res.agentAutoUpdate ? "on" : "off";
      setAgentAuto(a);
      loadedAgentAuto.current = a;
      qc.invalidateQueries({ queryKey: ["instanceUpdate"] });
      // A changed channel means the cached "latest" is for the old channel — refresh it.
      if (data && res.channel !== data.channel) check.mutate(true);
    },
  });

  const upd = useUpdateStream();
  const working = WORKING.includes(upd.phase);
  // Work is running on the hub: "Update now" asks before cutting it off. `ask` is what the owner saw on the card, `upd.held` what the hub answered.
  const [ask, setAsk] = useState<InFlightItem[] | null>(null);
  const running = data?.inFlight ?? [];
  // "Update anyway" was pressed: the dialog stays up, its button spinning, until the hub has answered.
  const [forcing, setForcing] = useState(false);
  const confirmItems = upd.held ?? ask;
  useEffect(() => {
    if (forcing && upd.phase !== "starting") {
      setForcing(false);
      setAsk(null);
    }
  }, [forcing, upd.phase]);
  // The page keeps running the OLD web bundle after the hub updates — celebrate, and the card offers a Reload.
  const phase = upd.phase;
  const target = upd.target;
  useEffect(() => {
    if (phase === "done") toast(t("settings.updatedTo", { version: target ?? "" }), "success");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  if (!isOwner) return null;

  return (
    <Card style={{ padding: 18 }}>
      <div style={{ fontWeight: 600, marginBottom: 2 }}>{t("settings.updates")}</div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("settings.updatesDesc")}</p>

      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <span style={{ fontSize: 13 }}>
          <span style={{ color: "var(--c-tx3)" }}>{t("settings.updateCurrent")}: </span>
          <code>{data?.current ?? "…"}</code>
        </span>
        {data?.updateAvailable ? (
          <Badge tone="gold">{t("settings.updateAvailable")} — {data.latest}</Badge>
        ) : (
          <Badge tone="muted">{data?.latest ? t("settings.updateUpToDate") : t("settings.updateUnknown")}</Badge>
        )}
        {data?.changelogUrl && (
          <a href={data.changelogUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: "var(--c-a)" }}>
            {t("settings.updateViewChangelog")}
          </a>
        )}
      </div>

      {data?.updater && <UpdaterPanel updater={data.updater} updateRunning={working} />}

      {data && (
        <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "-6px 0 14px", overflowWrap: "anywhere" }}>
          {data.checksEnabled === false ? (
            t("settings.updateChecksDisabled")
          ) : (
            <>
              {data.lastCheckedAt ? t("settings.updateLastChecked", { when: relativeTime(data.lastCheckedAt) }) : t("settings.updateUnknown")}
              {data.lastCheckError && (
                <span style={{ color: "var(--c-r)" }}> · {t("settings.updateLastCheckFailed", { reason: data.lastCheckError })}</span>
              )}
            </>
          )}
        </p>
      )}

      {/* Run in progress / finished: the stepper. The button below is hidden for the whole run (no double-fire). */}
      {(working || upd.phase === "done" || upd.phase === "failed" || upd.phase === "recovery_required") && <UpdateProgress upd={upd} />}

      {/* An earlier update stopped half-way: say so and offer to finish it (not while a run is in progress or done). */}
      {data?.halfUpdate && !working && upd.phase !== "done" && upd.phase !== "recovery_required" && (
        <p role="status" data-testid="update-half-note" style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 14px", overflowWrap: "anywhere" }}>
          <strong>{t("settings.updateHalfTitle")}.</strong>{" "}
          {t(data.updateAvailable ? "settings.updateHalfNote" : "settings.updateHalfNoRelease", {
            envVersion: data.halfUpdate.envVersion,
            runningVersion: data.halfUpdate.runningVersion,
          })}
        </p>
      )}

      {/* Work is running: an update would cut it off, so it waits (an automatic one retries each check and runs the first time the hub is idle). */}
      {data?.updateAvailable && running.length > 0 && !working && upd.phase !== "done" && (
        <div
          role="status"
          data-testid="update-held"
          style={{ border: "1px solid var(--c-bd)", borderLeft: "3px solid var(--c-am)", borderRadius: "var(--r1)", padding: 12, margin: "0 0 14px" }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Badge tone="warn">{t("inFlight.heldTitle")}</Badge>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{heldSummary(t, running)}</span>
          </div>
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "6px 0 0" }}>
            {data.autoUpdate
              ? t("settings.updateHeldAuto", { minutes: data.checkIntervalMin })
              : t("settings.updateHeldManual")}
            {data.hold ? ` ${t("settings.updateHeldSince", { when: relativeTime(data.hold.since) })}` : ""}
          </p>
          <InFlightList items={running} />
        </div>
      )}

      {!working && upd.phase !== "done" && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", margin: "0 0 14px" }}>
          {/* Don't invite another update when the stack needs manual recovery. */}
          {data?.updateAvailable && upd.phase !== "recovery_required" && (
            <Btn onClick={() => (running.length > 0 ? setAsk(running) : upd.start())} loading={upd.phase === "starting"}>
              {data.halfUpdate ? t("settings.updateFinish") : t("settings.updateNow")}
            </Btn>
          )}
          {/* Non-started outcomes (already up to date, notify-only, in progress…); failures render inside the stepper. */}
          {upd.messageKey && upd.phase !== "failed" && upd.phase !== "recovery_required" && (
            <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t(upd.messageKey)}</span>
          )}
        </div>
      )}

      <Field label={t("settings.updateChannel")} htmlFor="upd-channel" hint={t("settings.channelAutoHint")}>
        <Select
          id="upd-channel"
          value={channel}
          onChange={setChannel}
          options={[
            {
              value: "auto",
              // What Automatic WOULD resolve to is a property of the running build, not of the current pin:
              // a prerelease build (0.1.0-beta.N) follows Beta, a release build follows Stable.
              label: t("settings.channelAuto", {
                channel: t(autoChannelFor(data?.current) === "beta" ? "settings.channelBeta" : "settings.channelStable"),
              }),
            },
            { value: "stable", label: t("settings.channelStable") },
            { value: "beta", label: t("settings.channelBeta") },
          ]}
        />
      </Field>

      <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer", fontSize: 13, margin: "14px 0" }}>
        <input type="checkbox" checked={autoUpdate} onChange={(e) => setAutoUpdate(e.target.checked)} style={{ marginTop: 2, accentColor: "var(--c-a)" }} />
        <span>
          <span style={{ fontWeight: 600 }}>{t("settings.updateAuto")}</span>
          <span style={{ display: "block", fontSize: 11, color: "var(--c-tx3)" }}>{t("settings.updateAutoHint")}</span>
          {data && <span style={{ display: "block", fontSize: 11, color: "var(--c-tx3)", marginTop: 2 }}>{t("settings.updateChecksEvery", { minutes: data.checkIntervalMin })}</span>}
        </span>
      </label>

      <fieldset style={{ border: "none", padding: 0, margin: "0 0 14px" }}>
        <legend style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{t("settings.agentAutoTitle")}</legend>
        {(["follow", "on", "off"] as const).map((v) => (
          <label key={v} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, minHeight: 32, cursor: "pointer" }}>
            <input type="radio" name="agent-auto-update" checked={agentAuto === v} onChange={() => setAgentAuto(v)} style={{ accentColor: "var(--c-a)" }} />
            {t(v === "follow" ? "settings.agentAutoFollow" : v === "on" ? "settings.agentAutoOn" : "settings.agentAutoOff")}
          </label>
        ))}
        <span style={{ display: "block", fontSize: 11, color: "var(--c-tx3)" }}>{t("settings.agentAutoHint")}</span>
      </fieldset>

      {save.isError && (
        <div style={{ color: "var(--c-r)", fontSize: 12, marginBottom: 8 }}>
          {save.error instanceof Error ? save.error.message : t("settings.updateSaveFailed")}
        </div>
      )}

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("settings.updateSave")}</Btn>
        <Btn
          variant="ghost"
          onClick={() => check.mutate(false)}
          disabled={check.isPending || data?.checksEnabled === false}
          title={data?.checksEnabled === false ? t("settings.updateChecksDisabled") : undefined}
        >
          {check.isPending ? t("settings.updateChecking") : t("settings.updateCheck")}
        </Btn>
      </div>

      {confirmItems && (
        <UpdateAnywayDialog
          items={confirmItems}
          loading={upd.phase === "starting"}
          onCancel={() => {
            setAsk(null);
            upd.dismissHeld();
          }}
          onConfirm={() => {
            setForcing(true);
            void upd.start({ force: true });
          }}
        />
      )}
    </Card>
  );
}
