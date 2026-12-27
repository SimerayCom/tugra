"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useT } from "../../../i18n/provider";
import { Badge, Btn, Card, LinkBtn } from "../../../components/ui";
import { Field, Select, useSaveFeedback } from "../../../components/form";
import { useToast } from "../../../components/toast";
import { relativeTime } from "../../../lib/fleet";
import { formatElapsed, updateReviewHref } from "../../../lib/update-review";
import { Loader2 } from "lucide-react";
import { InFlightList } from "../../../components/in-flight-list";
import { SeverityMark } from "../../../components/status-parts";
import { RUN_SEVERITY } from "../../../components/update/update-run";
import { heldSummary } from "../../../lib/in-flight";
import type { InstanceUpdaterStatus } from "../../../lib/types";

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
  "restore_running",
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
 * null unless the user owns the instance (the hub enforces the same guard). An available update is reviewed and started
 * on its own page.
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
    refetchInterval: (q) => (q.state.data?.updater?.state === "refreshing" || q.state.data?.lastRun?.status === "running" ? 3000 : false),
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

  const running = data?.inFlight ?? [];
  const lastRun = data?.lastRun ?? null;
  const working = lastRun?.status === "running";
  const waiting = data?.waiting && !data.waiting.ended ? data.waiting : null;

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

      {/* An earlier update stopped half-way: say so and offer to finish it (not while a run is in progress or done). */}
      {data?.halfUpdate && !working && (
        <p role="status" data-testid="update-half-note" style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 14px", overflowWrap: "anywhere" }}>
          <strong>{t("settings.updateHalfTitle")}.</strong>{" "}
          {t(data.updateAvailable ? "settings.updateHalfNote" : "settings.updateHalfNoRelease", {
            envVersion: data.halfUpdate.envVersion,
            runningVersion: data.halfUpdate.runningVersion,
          })}
        </p>
      )}

      {/* Work is running: an update would cut it off, so it waits (an automatic one retries each check and runs the first time the hub is idle). */}
      {data?.updateAvailable && running.length > 0 && !working && (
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

      {waiting && <p role="status" style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 14px" }}>{t("instanceUpdate.card.waiting", { version: waiting.target })}</p>}

      {/* What an update affects, the update itself and its report have a page of their own. */}
      {lastRun && (
        <div data-testid="update-last-run" style={{ display: "flex", alignItems: "center", gap: "4px 10px", flexWrap: "wrap", fontSize: 13, margin: "0 0 14px" }}>
          <span style={{ color: "var(--c-tx3)" }}>{t(working ? "instanceUpdate.card.running" : "instanceUpdate.run.last")}: {lastRun.to}</span>
          <SeverityMark severity={RUN_SEVERITY[lastRun.status]} label={t(`instanceUpdate.run.word.${lastRun.status}`)} />
          <Link href={updateReviewHref(lastRun.id)} className="tg-link">{t(working ? "instanceUpdate.card.open" : "instanceUpdate.run.lastLink")}</Link>
        </div>
      )}
      {data?.updateAvailable && !working && (
        <div style={{ margin: "0 0 14px" }}>
          <LinkBtn href={updateReviewHref()}>{t(data.halfUpdate ? "instanceUpdate.card.finish" : "instanceUpdate.card.review")}</LinkBtn>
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
          <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}>{t("settings.updateAutoHint")}</span>
          {data && <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)", marginTop: 2 }}>{t("settings.updateChecksEvery", { minutes: data.checkIntervalMin })}</span>}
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
        <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}>{t("settings.agentAutoHint")}</span>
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
    </Card>
  );
}
