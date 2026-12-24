"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { MoveOffServerRow, MoveOffStatusView, MoveOffStep, MoveOffStepProgress } from "@tugra/shared";
import { api, ApiError } from "../lib/api";
import { useT } from "../i18n/provider";
import { useTeamContext, useTeamScope } from "./team-scope";
import { GRANT_TONE, STAGE_TONE, STEP_LETTER, connectHref, coolifyRows, hasCoolifyMove, currentStep, hostOnly, readyToShutDown, rowAction, shutdownBlockers, sortRows, startsTakeoverFlow, stepOf, teamProgress } from "../lib/coolify-move";
import { formatDateTime } from "../lib/format-time";
import { relativeTime } from "../lib/fleet";
import { Select } from "./form";
import { Badge, LinkBtn, SectionCard, Spinner } from "./ui";
import { CampaignReportList } from "./campaign-report-list";
import { CoolifyTakeOverButton } from "./coolify-take-over-button";

type T = ReturnType<typeof useT>;

const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "8px 0", display: "flex", gap: "4px 10px", flexWrap: "wrap", alignItems: "center", minWidth: 0, fontSize: 13 };
const dim: React.CSSProperties = { fontSize: 12.5, color: "var(--c-tx2)", lineHeight: 1.5, margin: 0 };
/** The row or card a server page asked for. */
const focused: React.CSSProperties = { outline: "2px solid var(--c-lapis)", outlineOffset: 2, borderRadius: "var(--r1)" };

function StepCard({ step, progress, current, focus, children }: { step: MoveOffStep; progress: MoveOffStepProgress; current: boolean; focus?: boolean; children: React.ReactNode }) {
  const t = useT();
  const optional = step === "consolidate" && progress.total === 0;
  return (
    <div data-testid={`step-${step}`} data-current={current ? "true" : "false"} data-focus={focus ? "true" : undefined} tabIndex={focus ? -1 : undefined} style={focus ? focused : undefined}>
      <SectionCard
        title={t(`coolifyMove.step.${step}.title`)}
        desc={t(`coolifyMove.step.${step}.desc`)}
        right={
          <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            {current && <Badge tone="gold">{t("coolifyMove.step.current")}</Badge>}
            <Badge tone={progress.complete ? "ok" : optional ? "muted" : "lapis"}>
              {optional ? t("coolifyMove.step.optional") : progress.complete ? t("coolifyMove.step.complete") : t("coolifyMove.step.progress", { done: progress.done, total: progress.total })}
            </Badge>
          </span>
        }
      >
        {children}
      </SectionCard>
    </div>
  );
}

function RowAction({ row, step, t, teamId, hubServerId, hubTeamId }: { row: MoveOffServerRow; step: "takeover" | "cleanup"; t: T; teamId: string; hubServerId: string | null; hubTeamId: string | null }) {
  // Step B only starts once a server is taken over; before that its action is step A's.
  if (step === "cleanup" && (row.stage === "agent" || row.stage === "takeover")) return <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("coolifyMove.step.takeover.title")}</span>;
  if (step === "takeover" && (row.stage === "cleanup" || row.stage === "done")) return <Badge tone="ok">{t("coolifyMove.step.complete")}</Badge>;
  if (step === "takeover" && startsTakeoverFlow(row)) return <CoolifyTakeOverButton row={row} teamId={teamId} hubServerId={hubServerId} hubTeamId={hubTeamId} />;
  const a = rowAction(row);
  if (!a) return null;
  return (
    <Link href={a.href} className="tg-link" style={{ fontSize: 12.5, minHeight: 44, display: "inline-flex", alignItems: "center" }}>
      {t(a.labelKey)}
    </Link>
  );
}

function ServerList({ rows, step, teamId, hubServerId, hubTeamId, focus }: { rows: MoveOffServerRow[]; step: "takeover" | "cleanup"; teamId: string; hubServerId: string | null; hubTeamId: string | null; focus: string | null }) {
  const t = useT();
  if (rows.length === 0) return <p style={dim}>{t("coolifyMove.step.noRows")}</p>;
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {rows.map((r) => (
        <li key={r.serverId} style={r.serverId === focus ? { ...li, ...focused, padding: 8 } : li} data-testid={`row-${step}-${r.serverId}`} data-focus={r.serverId === focus ? "true" : undefined} aria-current={r.serverId === focus ? "true" : undefined} tabIndex={r.serverId === focus ? -1 : undefined}>
          <Link href={`/servers/${encodeURIComponent(r.serverId)}`} className="tg-link" style={{ fontWeight: 600, flex: "1 1 140px", minWidth: 0, overflowWrap: "anywhere" }}>
            {r.name}
          </Link>
          <Badge tone={r.agentOnline ? "ok" : "danger"}>{r.agentOnline ? t("coolifyMove.line.agent.online") : t("coolifyMove.line.agent.offline")}</Badge>
          {step === "takeover" ? (
            <Badge tone={r.takeover === "none" ? "muted" : r.takeover === "FAILED" ? "danger" : r.takeover === "VERIFIED" ? "ok" : "lapis"}>
              {r.takeover === "none" ? t("coolifyMove.line.takeover.none") : t(`coolifyInPlace.status.${r.takeover}`)}
            </Badge>
          ) : (
            <Badge tone={r.cleanup === "none" ? "muted" : r.cleanup === "CLEANED" || (r.cleanup === "READY" && r.nothingLeft) ? "ok" : r.cleanup === "FAILED" ? "danger" : "warn"}>
              {r.cleanup === "none" ? t("coolifyMove.line.cleanup.none") : r.cleanup === "READY" && r.nothingLeft ? t("coolifyMove.line.cleanup.nothingLeft") : t(`coolifyCleanup.status.${r.cleanup}`)}
            </Badge>
          )}
          <span style={{ fontSize: 12, color: "var(--c-tx3)", flexBasis: "100%" }}>{t(`coolifyMove.stage.${r.stage}`)}</span>
          <RowAction row={r} step={step} t={t} teamId={teamId} hubServerId={hubServerId} hubTeamId={hubTeamId} />
        </li>
      ))}
    </ul>
  );
}

function Prelude({ v }: { v: MoveOffStatusView }) {
  const t = useT();
  const hub = v.hub;
  return (
    <SectionCard title={t("coolifyMove.prelude.title")} desc={t("coolifyMove.prelude.desc")}>
      {!hub ? (
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <p style={{ ...dim, flex: "1 1 200px" }}>{t("coolifyMove.prelude.none")}</p>
          <LinkBtn href="/import/coolify-host">{t("coolifyMove.prelude.connect")}</LinkBtn>
        </div>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }} data-testid="prelude-lines">
          <li style={li}>
            <span style={{ fontWeight: 600, flex: "1 1 150px" }}>{t("coolifyMove.line.read.label")}</span>
            <Badge tone={hub.readAt ? "ok" : "warn"}>
              {hub.readAt ? (hub.knownServers !== null ? t("coolifyMove.line.read.done", { when: relativeTime(hub.readAt, t), servers: hub.knownServers }) : t("coolifyMove.line.read.doneNoCount", { when: relativeTime(hub.readAt, t) })) : t("coolifyMove.line.read.never")}
            </Badge>
          </li>
          {hub.unlinkedServers !== null && hub.unlinkedServers > 0 && (
            <li style={li} data-testid="unlinked-servers">
              <span style={{ fontWeight: 600, flex: "1 1 150px" }}>{t("coolifyMove.line.unlinked.label")}</span>
              <Badge tone="warn">{t("coolifyMove.line.unlinked.some", { count: hub.unlinkedServers })}</Badge>
              <Link href={connectHref(hub.serverId)} className="tg-link" style={{ fontSize: 12.5, minHeight: 44, display: "inline-flex", alignItems: "center" }}>
                {t("coolifyMove.line.unlinked.open")}
              </Link>
            </li>
          )}
          <li style={li}>
            <span style={{ fontWeight: 600, flex: "1 1 150px" }}>{t("coolifyMove.line.agents.label")}</span>
            <Badge tone={hub.agents ? (hub.agents.total > 0 && hub.agents.online === hub.agents.total ? "ok" : hub.agents.installing > 0 ? "lapis" : hub.agents.online > 0 ? "warn" : "muted") : hub.ssh ? (hub.ssh.failed > 0 ? "warn" : hub.ssh.finished ? "ok" : "lapis") : "muted"}>
              {hub.agents ? agentsLine(t, hub.agents) : hub.ssh ? t("coolifyMove.line.agents.some", { online: hub.ssh.online, total: hub.ssh.total, failed: hub.ssh.failed, pending: hub.ssh.pending }) : t("coolifyMove.line.agents.none")}
            </Badge>
          </li>
          <li style={li}>
            <span style={{ fontWeight: 600, flex: "1 1 150px" }}>{t("coolifyMove.line.secrets.label")}</span>
            <Badge tone={GRANT_TONE[hub.secrets]}>
              {hub.secrets === "active" && hub.secretsExpiresAt ? t("coolifyMove.line.secrets.active", { when: formatDateTime(hub.secretsExpiresAt) }) : t(`coolifyMove.line.secrets.${hub.secrets}`)}
            </Badge>
          </li>
          <li style={li}>
            <Link href={connectHref(hub.serverId)} className="tg-link" style={{ fontSize: 12.5, minHeight: 44, display: "inline-flex", alignItems: "center" }}>
              {t("coolifyMove.prelude.openHost")}
            </Link>
          </li>
        </ul>
      )}
    </SectionCard>
  );
}

/** The four steps with what is done, per server. Pure view of one status. */
/** The agents line from what the servers are now: online of all, then what is not (offline, no agent yet, installing now), only the parts that apply. */
export function agentsLine(t: (k: string, p?: Record<string, string | number>) => string, a: { total: number; online: number; offline: number; missing: number; installing: number }): string {
  if (a.total === 0) return t("coolifyMove.line.agents.none");
  const parts = [t("coolifyMove.line.agents.online", { online: a.online, total: a.total })];
  if (a.offline > 0) parts.push(t("coolifyMove.line.agents.offline", { count: a.offline }));
  if (a.missing > 0) parts.push(t("coolifyMove.line.agents.missing", { count: a.missing }));
  if (a.installing > 0) parts.push(t("coolifyMove.line.agents.installing", { count: a.installing }));
  return parts.join(", ");
}

function Summary({ s }: { s: NonNullable<MoveOffStatusView["summary"]> }) {
  const t = useT();
  return (
    <div data-testid="moved-off">
      <SectionCard title={t("coolifyMove.summary.title")} desc={t("coolifyMove.summary.desc", { when: formatDateTime(s.finishedAt) })}>
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {(["servers", "apps", "databases"] as const).map((k) => (
            <li key={k} style={li}>
              <span style={{ fontWeight: 600, flex: "1 1 150px" }}>{t(`coolifyMove.summary.${k}`)}</span>
              <span>{s[k]}</span>
            </li>
          ))}
        </ul>
      </SectionCard>
    </div>
  );
}

export function MoveOffBody({ v, teamId, focus = null }: { v: MoveOffStatusView; teamId: string; focus?: string | null }) {
  const t = useT();
  const movers = sortRows(coolifyRows(v.servers));
  const others = v.servers.filter((s) => !s.coolify && !s.isCoolifyHub);
  const cur = currentStep(v);
  const cleaned = stepOf(v, "cleanup");
  const ready = readyToShutDown(v);
  const blockers = shutdownBlockers(v);
  // the server a server page asked for: its row in the step it is in (the Coolify host: step D)
  const target = v.servers.find((s) => s.serverId === focus);
  const focusStep: MoveOffStep | null = !target ? null : target.isCoolifyHub ? "shutdown" : target.stage === "agent" || target.stage === "takeover" ? "takeover" : "cleanup";
  const root = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!focus || !focusStep || shown.current === focus) return;
    const el = root.current?.querySelector<HTMLElement>('[data-focus="true"]');
    if (!el) return;
    shown.current = focus;
    el.scrollIntoView?.({ block: "center" });
    el.focus({ preventScroll: true });
  }, [focus, focusStep]);
  const focusIn = (step: MoveOffStep) => (focusStep === step ? focus : null);
  return (
    <div ref={root} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {v.summary && <Summary s={v.summary} />}
      {cleaned.total > 0 && <p data-testid="overall" style={{ ...dim, fontSize: 13 }}>{t("coolifyMove.overall", { done: cleaned.done, total: cleaned.total })}</p>}
      {!v.hostRemovedAt && <Prelude v={v} />}
      {movers.length === 0 && !v.summary && <p data-testid="no-movers" style={dim}>{hostOnly(v) ? t("coolifyMove.hostOnly") : t("coolifyMove.noServers")}</p>}
      <StepCard step="takeover" progress={stepOf(v, "takeover")} current={cur === "takeover"}>
        <ServerList rows={movers} step="takeover" teamId={teamId} hubServerId={v.hub?.serverId ?? null} hubTeamId={v.hub?.teamId ?? null} focus={focusIn("takeover")} />
      </StepCard>
      <StepCard step="cleanup" progress={cleaned} current={cur === "cleanup"}>
        <ServerList rows={movers} step="cleanup" teamId={teamId} hubServerId={v.hub?.serverId ?? null} hubTeamId={v.hub?.teamId ?? null} focus={focusIn("cleanup")} />
      </StepCard>
      <StepCard step="consolidate" progress={stepOf(v, "consolidate")} current={false}>
        <p style={dim}>{v.projectMoves.total === 0 ? t("coolifyMove.consolidate.none") : t("coolifyMove.consolidate.counts", { total: v.projectMoves.total, completed: v.projectMoves.completed, active: v.projectMoves.active, failed: v.projectMoves.failed })}</p>
        <div style={{ marginTop: 10 }}>
          <LinkBtn href="/projects" variant="ghost">{t("coolifyMove.consolidate.openProjects")}</LinkBtn>
        </div>
      </StepCard>
      <StepCard step="shutdown" progress={stepOf(v, "shutdown")} current={cur === "shutdown" && !v.hostRemovedAt} focus={focusStep === "shutdown"}>
        {v.hostRemovedAt ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            <p data-testid="shutdown-state" style={dim}>{t("coolifyMove.shutdown.removed", { when: formatDateTime(v.hostRemovedAt) })}</p>
            {/* removed from Tugra is not shut down: the way to connect it again stays */}
            <LinkBtn href="/import/coolify-host" variant="ghost">{t("coolifyMove.prelude.connect")}</LinkBtn>
          </div>
        ) : !v.hub || ready ? (
          <p data-testid="shutdown-state" style={dim}>{!v.hub ? t("coolifyMove.shutdown.noHub") : t("coolifyMove.shutdown.ready")}</p>
        ) : (
          <div data-testid="shutdown-state" style={{ display: "grid", gap: 4 }}>
            <p style={dim}>{t("coolifyMove.shutdown.notReady")}</p>
            <ul style={{ ...dim, margin: 0, paddingLeft: 18 }}>
              {blockers.map((b) => (
                <li key={b.kind} data-testid={`shutdown-blocker-${b.kind}`}>
                  {t(`coolifyMove.shutdown.blocker.${b.kind}`, { count: "count" in b ? b.count : 0 })}
                </li>
              ))}
            </ul>
          </div>
        )}
        {v.hub && (
          <div style={{ marginTop: 10 }}>
            <LinkBtn href={`/servers/${encodeURIComponent(v.hub.serverId)}`} variant="ghost">{t("coolifyMove.prelude.openHost")}</LinkBtn>
          </div>
        )}
      </StepCard>
      <CampaignReportList teamId={teamId} extraTeamIds={v.campaigns.flatMap((c) => (c.teamId && c.teamId !== teamId ? [c.teamId] : []))} />
      {others.length > 0 && <p style={{ ...dim, color: "var(--c-tx3)" }}>{t("coolifyMove.others", { count: others.length })}</p>}
    </div>
  );
}

/**
 * Several Coolify teams map to several of your teams: one line per team with how far its servers are, so a team that is behind is seen
 * at a glance. Shown only when two or more teams have Coolify in them; "Show this team" picks the team the steps below are for.
 */
export function TeamsOverview({ teams, statuses, current, onPick }: { teams: Array<{ id: string; name: string }>; statuses: Record<string, MoveOffStatusView | undefined>; current: string; onPick: (id: string) => void }) {
  const t = useT();
  const lines = teams.flatMap((tm) => {
    const v = statuses[tm.id];
    return v && hasCoolifyMove(v) ? [{ team: tm, p: teamProgress(v) }] : [];
  });
  if (lines.length < 2) return null;
  const sum = lines.reduce((a, l) => ({ taken: a.taken + l.p.taken, cleaned: a.cleaned + l.p.cleaned, total: a.total + l.p.total }), { taken: 0, cleaned: 0, total: 0 });
  return (
    <SectionCard title={t("coolifyMove.overview.title")} desc={t("coolifyMove.overview.desc")}>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }} data-testid="teams-overview">
        {lines.map(({ team, p }) => (
          <li key={team.id} style={li} data-testid={`team-${team.id}`} data-current={team.id === current ? "true" : "false"}>
            <span style={{ fontWeight: 600, flex: "1 1 140px", minWidth: 0, overflowWrap: "anywhere" }}>{team.name}</span>
            <Badge tone={p.total === 0 ? "muted" : p.cleaned === p.total ? "ok" : "lapis"}>
              {p.total === 0 ? t("coolifyMove.overview.hubOnly") : t("coolifyMove.overview.progress", { taken: p.taken, total: p.total, cleaned: p.cleaned })}
            </Badge>
            {team.id === current ? (
              <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("coolifyMove.overview.shown")}</span>
            ) : (
              <button type="button" className="tg-link" onClick={() => onPick(team.id)} style={{ background: "none", border: "none", padding: 0, fontFamily: "inherit", fontSize: 12.5, minHeight: 44, cursor: "pointer" }}>
                {t("coolifyMove.overview.show")}
              </button>
            )}
          </li>
        ))}
      </ul>
      <p data-testid="teams-overview-total" style={{ ...dim, marginTop: 8 }}>{t("coolifyMove.overview.total", sum)}</p>
    </SectionCard>
  );
}

/** `/import/move-off-coolify`: walk the move A to D with every server's progress, read from one status route. */
export function CoolifyMoveChecklist() {
  const t = useT();
  const { teams } = useTeamContext();
  const { teamId: scope, setTeamId } = useTeamScope();
  const eligible = teams.filter((tm) => tm.role === "OWNER" || tm.role === "ADMIN");
  const params = useSearchParams();
  const focus = params.get("server");
  // opened from a server page: show that server's team once; the picker works as usual afterwards
  const wanted = eligible.find((tm) => tm.id === params.get("team"))?.id;
  const picked = useRef(false);
  useEffect(() => {
    if (!wanted || picked.current) return;
    picked.current = true;
    setTeamId(wanted);
  }, [wanted, setTeamId]);
  const teamId = eligible.find((tm) => tm.id === scope)?.id ?? eligible[0]?.id ?? "";
  const q = useQuery({ queryKey: ["coolify-move", teamId], queryFn: () => api.coolifyMoveStatus(teamId), enabled: !!teamId, refetchInterval: 10_000 });
  // The same status per team (same cache keys), for the per-team overview; a team that cannot be read is simply left out of it.
  const all = useQueries({ queries: eligible.map((tm) => ({ queryKey: ["coolify-move", tm.id], queryFn: () => api.coolifyMoveStatus(tm.id), enabled: eligible.length > 1, refetchInterval: 10_000, retry: false })) });
  const statuses: Record<string, MoveOffStatusView | undefined> = {};
  eligible.forEach((tm, i) => { statuses[tm.id] = all[i]?.data; });
  const forbidden = q.error instanceof ApiError && q.error.status === 403;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {eligible.length > 1 && (
        <TeamPick teams={eligible} value={teamId} />
      )}
      {eligible.length > 1 && <TeamsOverview teams={eligible} statuses={statuses} current={teamId} onPick={setTeamId} />}
      {teams.length > 0 && eligible.length === 0 && <p role="alert" style={{ ...dim, color: "var(--c-r)" }}>{t("coolifyMove.error.forbidden")}</p>}
      {q.isLoading && !!teamId && <Spinner />}
      {q.isError && <p role="alert" style={{ ...dim, color: "var(--c-r)" }}>{forbidden ? t("coolifyMove.error.forbidden") : t("coolifyMove.error.generic")}</p>}
      {q.data && <MoveOffBody v={q.data} teamId={teamId} focus={focus} />}
    </div>
  );
}

function TeamPick({ teams, value }: { teams: Array<{ id: string; name: string }>; value: string }) {
  const t = useT();
  const { setTeamId } = useTeamScope();
  return (
    <label style={{ display: "grid", gap: 4, fontSize: 13, maxWidth: 320 }}>
      <span>{t("coolifyMove.team")}</span>
      <Select value={value} onChange={(id) => setTeamId(id)} ariaLabel={t("coolifyMove.team")} options={teams.map((tm) => ({ value: tm.id, label: tm.name }))} />
    </label>
  );
}
