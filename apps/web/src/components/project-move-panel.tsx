"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProjectMoveCheck, ProjectMoveItemProgress, ProjectMoveView } from "@tugra/shared";
import { api, type ProjectMoveDbPortChoice, type ProjectMovePreviewView } from "../lib/api";
import { useT } from "../i18n/provider";
import { codeText, detailVars } from "../lib/app-move";
import { MOVE_ACKS, ackBody, blockersOf, imageCarryStats, moveCanCancel, moveCanRollback, moveErrorKey, moveHasSafetyCopy, moveIsActive, parseWarning, projectMoveProgress, warningVars, splitAckBlockers, targetServers, type AckItem, type MoveAckKey } from "../lib/project-server-move";
import { fmtBytes } from "../lib/fleet";
import { formatDateTime, formatUtcDay } from "../lib/format-time";
import { formatBytes, formatDuration } from "../lib/import";
import { Badge, Btn, SectionCard, Working } from "./ui";
import { Checkbox, Select } from "./form";
import { useConfirm } from "./confirm";
import { ProjectMoveDbReport } from "./project-move-db-report";
import { ProjectMoveDowntimeReport } from "./project-move-downtime";
import { ProjectMoveDbPorts } from "./project-move-db-ports";
import { MoveRollbackReport } from "./move-rollback-report";
import { ProjectMoveDns } from "./project-move-dns";
import { SponsorThanks } from "./sponsor-thanks";
import { ProgressView } from "./progress-view";

const PHASE_TONE = { QUEUED: "muted", PRECHECK: "lapis", MOVING: "lapis", VERIFYING: "lapis", CUTOVER: "lapis", COMPLETED: "ok", ROLLING_BACK: "run", ROLLED_BACK: "muted", FAILED: "danger" } as const;
const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "8px 0", display: "flex", gap: "4px 10px", flexWrap: "wrap", alignItems: "center", minWidth: 0, fontSize: 13 };
const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" };
const note = (color: string): React.CSSProperties => ({ margin: "8px 0 0", fontSize: 12.5, color });

function Blockers({ blockers }: { blockers: ProjectMovePreviewView["blockers"] }) {
  const t = useT();
  return (
    <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0 }} role="alert">
      {blockers.map((b, i) => (
        <li key={`${b.code}:${b.ref ?? ""}:${i}`} style={{ ...li, color: "var(--c-r)" }}>
          {b.ref && <strong>{b.ref}</strong>}
          {b.items && b.items.length > 0 ? (
            // each finding of the app (or server) with its own text and numbers: what is missing, which version, how much disk
            <ul style={{ listStyle: "none", margin: 0, padding: 0, flex: "1 1 100%" }}>
              {b.items.map((it, n) => (
                <li key={`${it.code}:${n}`}>{codeText(t, "Blocker", it.code, "", detailVars(it.details))}</li>
              ))}
            </ul>
          ) : (
            <span>{t(`projectMove.blocker.${b.code}`, { codes: (b.codes ?? []).join(", "), ...detailVars(b.details) })}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What the operator can accept to go on, one checkbox each with the plain consequence under it. Ticking one re-checks the move. */
function Acknowledgements({ items, ticked, busy, onToggle }: { items: AckItem[]; ticked: Partial<Record<MoveAckKey, boolean>>; busy: boolean; onToggle: (ack: MoveAckKey, on: boolean) => void }) {
  const t = useT();
  return (
    <div data-testid="project-move-acks" style={{ marginTop: 10 }}>
      <div style={{ ...note("var(--c-tx2)"), fontWeight: 600, margin: 0 }}>{t("projectMove.ackTitle")}</div>
      <ul style={{ listStyle: "none", margin: "4px 0 0", padding: 0 }}>
        {items.map((i) => {
          const def = MOVE_ACKS.find((a) => a.ack === i.ack)!;
          return (
            <li key={i.ack} style={{ ...li, display: "block", padding: "10px 0" }}>
              <Checkbox checked={ticked[i.ack] === true} disabled={busy} onChange={(on) => onToggle(i.ack, on)} label={t(def.label)} />
              <div style={{ ...dim, margin: "2px 0 0 24px" }}>{t(def.text)}</div>
              {i.apps.length > 0 && <div style={{ ...dim, margin: "2px 0 0 24px" }}>{t("projectMove.ackApps", { apps: i.apps.join(", ") })}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What the row comparison covered: exact counts say so, an estimate says "estimated". Never a percentage. */
function consistencyLine(t: ReturnType<typeof useT>, c: NonNullable<ProjectMoveCheck["consistency"]>): string {
  // Redis / KeyDB: the keys each logical database held, one by one ("db0: 2, db3: 1")
  const spaces = c.keyspaces && c.keyspaces.length > 0 ? ` ${t("projectMove.report.keyspaces", { list: c.keyspaces.map((k) => `db${k.db}: ${k.keys}`).join(", ") })}` : "";
  if (c.estimatedObjects === 0) return t("projectMove.report.consistencyExact", { objects: c.objects, rows: c.rows }) + spaces;
  if (c.exactObjects === 0) return t("projectMove.report.consistencyEstimated", { objects: c.objects }) + spaces;
  return t("projectMove.report.consistencyMixed", { objects: c.objects, exact: c.exactObjects, rows: c.rows, estimated: c.estimatedObjects }) + spaces;
}

/** Every earlier move of the project, newest first: when it ran, from which server to which, how it ended, and its report on demand. */
function EarlierMoves({ moves, serverName }: { moves: ProjectMoveView[]; serverName: (id: string) => string }) {
  const t = useT();
  return (
    <div style={{ marginTop: 16 }}>
      <h4 style={{ fontSize: 12.5, fontWeight: 600, margin: "0 0 6px" }}>{t("projectMove.earlier")}</h4>
      <ul aria-label={t("projectMove.earlier")} style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {moves.map((m) => (
          <li key={m.id} style={{ borderTop: "1px solid var(--c-bd)", padding: "8px 0" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12.5 }}>
              <span className="mono" style={dim}>{formatUtcDay(m.createdAt)}</span>
              <span>{t("projectMove.earlierRoute", { from: serverName(m.sourceServerId), to: serverName(m.targetServerId) })}</span>
              <Badge tone={PHASE_TONE[m.phase]}>{t(`projectMove.phase.${m.phase}`)}</Badge>
            </div>
            <details style={{ marginTop: 4 }}>
              <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--c-tx2)" }}>{t("projectMove.earlierReport")}</summary>
              <Progress move={m} />
            </details>
            <MoveRecord move={m} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A move that has stopped for good: the owner may mark it as dealt with. */
const FINISHED: ReadonlySet<string> = new Set(["COMPLETED", "ROLLED_BACK", "FAILED"]);

/**
 * The owner's own record on a move in the history: whether it was dealt with (checked, nothing left) and a note. Saved with the move; only
 * a team owner may change it (the hub says so otherwise).
 */
function MoveRecord({ move }: { move: ProjectMoveView }) {
  const t = useT();
  const qc = useQueryClient();
  const [note, setNote] = useState(move.note ?? "");
  const [done, setDone] = useState(!!move.completedAt);
  const finished = FINISHED.has(move.phase);
  const save = useMutation({
    mutationFn: () => api.projectMoveAnnotate(move.id, { note: note.trim() || null, ...(finished ? { complete: done } : {}) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["project-moves", move.projectId] }),
    meta: { successMessage: t("projectMove.record.saved") },
  });
  return (
    <div data-testid="project-move-record" style={{ marginTop: 4, display: "grid", gap: 4 }}>
      {(move.completedAt || move.note) && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: 12 }}>
          {move.completedAt && <Badge tone="ok">{t("projectMove.record.doneOn", { date: formatUtcDay(move.completedAt) })}</Badge>}
          {move.note && <span style={{ color: "var(--c-tx2)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{move.note}</span>}
        </div>
      )}
      <details>
        <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--c-tx2)" }}>{t("projectMove.record.edit")}</summary>
        <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
          <textarea
            value={note}
            maxLength={2000}
            onChange={(e) => setNote(e.target.value)}
            aria-label={t("projectMove.record.note")}
            placeholder={t("projectMove.record.notePlaceholder")}
            style={{ width: "100%", minHeight: 60, resize: "vertical", fontSize: 12.5, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 8, boxSizing: "border-box" }}
          />
          {finished && <Checkbox checked={done} onChange={setDone} label={t("projectMove.record.done")} />}
          <div>
            <Btn onClick={() => save.mutate()} loading={save.isPending} disabled={save.isPending} style={{ minHeight: 44 }}>
              {t("projectMove.record.save")}
            </Btn>
          </div>
        </div>
      </details>
    </div>
  );
}

/** An app's image being made before anything stops: what is happening and for how long (the screen polls, so the time moves). */
function buildProgressText(t: ReturnType<typeof useT>, p: ProjectMoveItemProgress): string {
  const since = p.startedAt ? Date.parse(p.startedAt) : NaN;
  const elapsed = Number.isFinite(since) ? formatDuration((Date.now() - since) / 1000) : null;
  return elapsed ? t("projectMove.progress.build", { elapsed }) : t("projectMove.progress.buildStarting");
}

/** An image on its way to the target: percentage, parts and bytes, then the rate and the time left when they can be known. */
function imageProgressText(t: ReturnType<typeof useT>, p: ProjectMoveItemProgress): string {
  const s = imageCarryStats(p, Date.now());
  if (!s || !p.parts) return t("projectMove.progress.imageNoParts", { bytes: formatBytes(p.bytes) });
  if (p.parts.done >= p.parts.total) return t("projectMove.progress.imageLoading", { bytes: formatBytes(p.bytes) });
  const head = t("projectMove.progress.image", { pct: s.pct, done: p.parts.done, total: p.parts.total, bytes: formatBytes(p.bytes) });
  const eta = formatDuration(s.etaSec);
  return s.bytesPerSec !== null && eta ? `${head} · ${t("projectMove.progress.imageRate", { rate: formatBytes(s.bytesPerSec), eta })}` : head;
}

function Progress({ move }: { move: ProjectMoveView }) {
  const t = useT();
  const warnings = move.report?.warnings ?? [];
  const progress = projectMoveProgress(move);
  // going back is not counted in items moved; and once every item has arrived the hub still checks and switches
  const undoing = move.phase === "ROLLING_BACK" || move.phase === "ROLLED_BACK";
  const checking = moveIsActive(move) && progress.done === progress.total;
  return (
    <div data-testid="project-move-progress">
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Badge tone={PHASE_TONE[move.phase]}>{t(`projectMove.phase.${move.phase}`)}</Badge>
        {move.failureCode && <span role="alert" style={{ color: "var(--c-r)", fontSize: 12.5 }}>{t(`projectMove.failure.${move.failureCode}`)}</span>}
        {move.failureDetail && (
          <span style={{ color: "var(--c-tx2)", fontSize: 12, fontFamily: "var(--font-mono)", wordBreak: "break-word" }}>
            {t("projectMove.failureDetail", { app: move.failureDetail.app, detail: move.failureDetail.detail })}
          </span>
        )}
      </div>
      <div style={{ marginTop: 8 }}>
        <ProgressView data={progress} summaryOnly title={undoing ? t(`projectMove.phase.${move.phase}`) : undefined} indeterminate={checking || move.phase === "ROLLING_BACK"} />
      </div>
      {move.rollback && move.rollback.steps.length > 0 && <MoveRollbackReport report={move.rollback} phase={move.phase} />}
      {["QUEUED", "PRECHECK", "MOVING", "VERIFYING", "CUTOVER"].includes(move.phase) && (
        <p data-testid="project-move-dns-wait" style={note("var(--c-tx3)")}>{t("projectMove.dnsWait")}</p>
      )}
      <ul style={{ listStyle: "none", margin: "8px 0 0", padding: 0 }}>
        {move.items.map((i) => (
          <li key={`${i.kind}:${i.refId}`} style={li}>
            <Badge tone="muted">{t(`projectMove.item.${i.kind}`)}</Badge>
            <strong>{i.name}</strong>
            <Badge tone={i.phase === "moved" ? "ok" : i.phase === "stopped" ? "danger" : "muted"}>{t(`projectMove.itemPhase.${i.phase}`)}</Badge>
            {i.tempAddress && <span className="mono" style={dim}>{t("projectMove.tempAddress", { address: i.tempAddress })}</span>}
            {i.progress && (
              <span className="mono" style={dim} data-testid={`project-move-progress-${i.refId}`}>
                {i.progress.step === "image"
                  ? imageProgressText(t, i.progress)
                  : i.progress.step === "build"
                  ? buildProgressText(t, i.progress)
                  : i.progress.step === "backup"
                  ? t("projectMove.progress.backup", { bytes: formatBytes(i.progress.bytes) })
                  : i.progress.total !== null
                    ? t(i.progress.scope === "main_database" ? "projectMove.progress.restoreMain" : "projectMove.progress.restore", { bytes: formatBytes(i.progress.bytes), total: formatBytes(i.progress.total) })
                    : t(i.progress.scope === "main_database" ? "projectMove.progress.restoreMainNoTotal" : "projectMove.progress.restoreNoTotal", { bytes: formatBytes(i.progress.bytes) })}
              </span>
            )}
            {/* bytes the pipe has moved so far: a dump has no known size until it ends, so never a percentage */}
            {!i.progress && i.bytes && i.bytes.done > 0 && <span style={dim}>{t(`projectMove.itemBytes.${i.bytes.stage}`, { size: fmtBytes(i.bytes.done) })}</span>}
          </li>
        ))}
      </ul>
      {move.report && (
        <>
          {move.report.checks.length > 0 && <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.report.title")}</h4>}
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {move.report.checks.map((c, idx) => (
              <li key={`${c.code}:${c.itemRef}:${idx}`} style={li}>
                <Badge tone={c.ok ? "ok" : c.blocking === false ? "warn" : "danger"}>{c.ok ? "OK" : "!"}</Badge>
                <span>{t(`projectMove.check.${c.code}`)}</span>
                <strong>{c.name}</strong>
                {c.consistency && c.code === "db_counts_match" && <span style={dim}>{consistencyLine(t, c.consistency)}</span>}
                {c.consistency && c.code === "db_users_match" && <span style={dim}>{t("projectMove.report.usersCarried", { count: c.consistency.users })}</span>}
                {c.consistency && c.code === "db_schema_match" && c.consistency.definersRewritten > 0 && <span style={dim}>{t("projectMove.report.definersRewritten", { count: c.consistency.definersRewritten })}</span>}
                {c.detail && <span style={dim}>{t("projectMove.report.checkDetail", c.detail)}</span>}
                {c.code === "temp_address" && <span style={dim}>{c.status ? t("projectMove.report.tempStatus", { status: c.status }) : t("projectMove.report.tempNoAnswer")}</span>}
              </li>
            ))}
          </ul>
          <ProjectMoveDbReport report={move.report} />
          {move.report.downtime && <ProjectMoveDowntimeReport downtime={move.report.downtime} />}
          {move.report.dns.length > 0 && <ProjectMoveDns steps={move.report.dns} phase={move.phase} actionRequired={move.report.actionRequired} />}
          {warnings.length > 0 && (
            <ul style={{ listStyle: "none", margin: "10px 0 0", padding: 0 }}>
              {warnings.map((w) => {
                const p = parseWarning(w);
                return <li key={w} style={dim}>{t(`projectMove.warning.${p.code}`, warningVars(p.code, p.ref))}</li>;
              })}
            </ul>
          )}
        </>
      )}
      {moveHasSafetyCopy(move) && move.archiveUntil && <p style={note("var(--c-tx3)")}>{t("projectMove.safety", { date: formatDateTime(move.archiveUntil) })}</p>}
    </div>
  );
}

/**
 * Move a project and everything under it to another server (owner only; the hub enforces it). The preview changes nothing and lists what
 * stops the move; starting needs the project's name typed; progress, the verification report and the DNS steps follow the stored move.
 */
export function ProjectMovePanel({ projectId, projectName, teamId, excludeServerNames }: { projectId: string; projectName: string; teamId: string; excludeServerNames: string[] }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [repointDns, setRepointDns] = useState(false);
  const [retainDays, setRetainDays] = useState(7);
  const [warmBuild, setWarmBuild] = useState(false);
  const [startBlockers, setStartBlockers] = useState<ProjectMovePreviewView["blockers"] | null>(null);
  // the acknowledgements the operator ticked, and every one the hub has asked for on this target (the hub stops listing a ticked one, the box must stay)
  const [ticked, setTicked] = useState<Partial<Record<MoveAckKey, boolean>>>({});
  const [asked, setAsked] = useState<AckItem[]>([]);
  // what the operator chose for a database's published host port that is taken on the new server (the hub never decides it)
  const [dbPorts, setDbPorts] = useState<Record<string, ProjectMoveDbPortChoice | undefined>>({});
  // the last answer stays on screen while the next check runs (a tick re-checks; the list must not flicker away)
  const [shown, setShown] = useState<ProjectMovePreviewView | null>(null);
  const remember = (blockers: ProjectMovePreviewView["blockers"]) => {
    const { acks } = splitAckBlockers(blockers);
    if (acks.length === 0) return;
    setAsked((prev) => {
      const merged = new Map(prev.map((a) => [a.ack, a.apps]));
      for (const a of acks) merged.set(a.ack, [...new Set([...(merged.get(a.ack) ?? []), ...a.apps])]);
      return [...merged].map(([ack, apps]) => ({ ack, apps }));
    });
  };

  const moves = useQuery({
    queryKey: ["project-moves", projectId],
    queryFn: () => api.projectMoveList(projectId),
    refetchInterval: (q) => (moveIsActive(q.state.data?.[0]) ? 3000 : false),
  });
  const earlier = moves.data?.slice(1) ?? [];
  // the server names: for the form, and for the earlier moves' from → to
  const servers = useQuery({ queryKey: ["servers", "team", teamId], queryFn: () => api.listServers({ teamId }), enabled: open || earlier.length > 0 });
  const last = moves.data?.[0] ?? null;
  const chosenPorts = Object.fromEntries(Object.entries(dbPorts).filter((e): e is [string, ProjectMoveDbPortChoice] => !!e[1]));
  const portsBody = Object.keys(chosenPorts).length ? { dbPorts: chosenPorts } : {};
  const body = { projectId, targetServerId: target, acknowledge: ackBody(ticked), ...portsBody };
  const preview = useMutation({
    mutationFn: (v: { acknowledge: Record<string, boolean>; dbPorts?: Record<string, ProjectMoveDbPortChoice> }) => {
      const ports = v.dbPorts ?? chosenPorts;
      return api.projectMovePreview({ projectId, targetServerId: target, acknowledge: v.acknowledge, ...(Object.keys(ports).length ? { dbPorts: ports } : {}) });
    },
    onSuccess: (r) => {
      setStartBlockers(null);
      setShown(r);
      remember(r.blockers);
    },
  });
  const start = useMutation({
    mutationFn: () => api.projectMoveStart({ ...body, repointDns, retainDays, confirmName: projectName, ...(warmBuild ? { warmBuild } : {}) }),
    onSuccess: () => {
      setStartBlockers(null);
      qc.invalidateQueries({ queryKey: ["project-moves", projectId] });
    },
    onError: (e) => {
      const b = blockersOf(e);
      setStartBlockers(b);
      if (b) remember(b);
    },
  });
  const cancel = useMutation({ mutationFn: (id: string) => api.projectMoveCancel(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["project-moves", projectId] }), meta: { successMessage: t("projectMove.cancelled") } });
  const rollback = useMutation({ mutationFn: (id: string) => api.projectMoveRollback(id, projectName), onSuccess: () => qc.invalidateQueries({ queryKey: ["project-moves", projectId] }) });
  const purge = useMutation({ mutationFn: (id: string) => api.projectMovePurge(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["project-moves", projectId] }) });

  const options = targetServers(servers.data ?? [], teamId, excludeServerNames);
  const p = shown;
  const { hard: blockers } = splitAckBlockers(startBlockers ?? p?.blockers ?? []);
  const askedAcks = MOVE_ACKS.map((d) => asked.find((a) => a.ack === d.ack)).filter((a): a is AckItem => !!a);
  const unticked = askedAcks.some((a) => ticked[a.ack] !== true);
  const choosePort = (databaseId: string, choice: ProjectMoveDbPortChoice | undefined) => {
    const next = { ...dbPorts, [databaseId]: choice };
    setDbPorts(next);
    preview.mutate({ acknowledge: ackBody(ticked), dbPorts: Object.fromEntries(Object.entries(next).filter((e): e is [string, ProjectMoveDbPortChoice] => !!e[1])) });
  };
  const toggleAck = (ack: MoveAckKey, on: boolean) => {
    const next = { ...ticked, [ack]: on };
    setTicked(next);
    preview.mutate({ acknowledge: ackBody(next) });
  };
  const running = moveIsActive(last);
  const err = preview.error ?? (startBlockers ? null : start.error) ?? cancel.error ?? rollback.error ?? purge.error;

  const onStart = async () => {
    if (!p) return;
    const ok = await confirm({
      title: t("projectMove.start"),
      body: t("projectMove.confirmBody", { n: p.items.length, server: options.find((s) => s.id === target)?.name ?? "", days: retainDays }),
      confirmLabel: t("projectMove.start"),
      confirmText: projectName,
      danger: true,
    });
    if (ok) start.mutate();
  };
  const onRollback = async (id: string) => {
    const ok = await confirm({ title: t("projectMove.rollback"), body: t("projectMove.rollbackBody"), confirmLabel: t("projectMove.rollback"), confirmText: projectName, danger: true });
    if (ok) rollback.mutate(id);
  };
  const onPurge = async (id: string) => {
    if (await confirm({ title: t("projectMove.purge"), body: t("projectMove.purgeBody"), confirmLabel: t("projectMove.purge"), danger: true })) purge.mutate(id);
  };

  // a move that ended badly closes the start form: the failure stays on screen with one "Try again" that opens a fresh form
  const endedBadly = !!last && (last.phase === "ROLLED_BACK" || last.phase === "FAILED");
  useEffect(() => {
    if (endedBadly) setOpen(false);
  }, [endedBadly, last?.id]);

  return (
    <SectionCard title={t("projectMove.title")} desc={t("projectMove.subtitle")}>
      {moves.data && !last && <p data-testid="project-move-none" style={{ ...dim, margin: "0 0 10px" }}>{t("projectMove.none")}</p>}
      {last && <Progress move={last} />}
      {last?.phase === "COMPLETED" && !last.report?.checks.some((c) => !c.ok) && <SponsorThanks subject={`project-move:${last.id}`} />}
      {last && FINISHED.has(last.phase) && <MoveRecord key={last.id} move={last} />}
      {last && moveCanCancel(last) && (
        <div style={{ marginTop: 10 }}>
          <Btn variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate(last.id)} style={{ minHeight: 44 }}>{t("projectMove.cancel")}</Btn>
        </div>
      )}
      {last && moveCanRollback(last) && (
        <div style={{ marginTop: 10 }}>
          <Btn variant="danger" loading={rollback.isPending} onClick={() => void onRollback(last.id)} style={{ minHeight: 44 }}>{t("projectMove.rollback")}</Btn>
          <p style={note("var(--c-tx3)")}>{t("projectMove.rollbackHint")}</p>
        </div>
      )}
      {last && moveHasSafetyCopy(last) && (
        <div style={{ marginTop: 10 }}>
          <Btn variant="ghost" loading={purge.isPending} onClick={() => void onPurge(last.id)} style={{ minHeight: 44 }}>{t("projectMove.purge")}</Btn>
          {purge.data && <span style={{ ...dim, marginLeft: 8 }}>{t("projectMove.purged", { removed: purge.data.removed, kept: purge.data.kept })}</span>}
        </div>
      )}

      {!running && !open && (
        <div style={{ marginTop: last ? 14 : 0 }}>
          <Btn variant="primary" onClick={() => setOpen(true)} style={{ minHeight: 44 }}>{t(endedBadly ? "projectMove.retry" : "projectMove.open")}</Btn>
        </div>
      )}

      {!running && open && (
        <div style={{ marginTop: last ? 14 : 0, display: "grid", gap: 10 }}>
          <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
            <span>{t("projectMove.target")}</span>
            <Select value={target} onChange={(v) => { setTarget(v); preview.reset(); setStartBlockers(null); setTicked({}); setAsked([]); setDbPorts({}); setShown(null); }} ariaLabel={t("projectMove.target")} placeholder={t("projectMove.pickTarget")} options={options.map((s) => ({ value: s.id, label: s.name }))} />
          </label>
          {servers.isFetching && !servers.data && <Working text={t("projectMove.loadingServers")} />}
          <Btn variant="ghost" disabled={!target} loading={preview.isPending} onClick={() => preview.mutate({ acknowledge: ackBody(ticked) })} style={{ minHeight: 44 }}>
            {preview.isPending ? t("projectMove.previewing") : t("projectMove.preview")}
          </Btn>

          {p && (
            <div data-testid="project-move-preview">
              <div style={dim}>{t("projectMove.willMove")}</div>
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {p.items.map((i) => (
                  <li key={`${i.kind}:${i.refId}`} style={li}>
                    <Badge tone="muted">{t(`projectMove.item.${i.kind}`)}</Badge>
                    <strong>{i.name}</strong>
                  </li>
                ))}
              </ul>
              {blockers.length > 0 && (
                <>
                  <div style={{ ...note("var(--c-r)"), fontWeight: 600 }}>{t("projectMove.blockersTitle")}</div>
                  <Blockers blockers={blockers} />
                </>
              )}
              <ProjectMoveDbPorts ports={p.dbPorts ?? []} choices={dbPorts} busy={preview.isPending || start.isPending} onChange={choosePort} />
              {askedAcks.length > 0 && <Acknowledgements items={askedAcks} ticked={ticked} busy={preview.isPending || start.isPending} onToggle={toggleAck} />}
              {blockers.length === 0 && !unticked && <p style={note("var(--c-g)")}>{t("projectMove.noBlockers")}</p>}
              {p.warnings.length > 0 && (
                <ul style={{ listStyle: "none", margin: "8px 0 0", padding: 0 }}>
                  {p.warnings.map((w, i) =>
                    w.code === "app_notice" ? (
                      (w.items ?? []).map((it, n) => <li key={`${w.ref}:${it.code}:${n}`} style={dim}>{`${w.ref ?? ""}: ${codeText(t, "Warn", it.code, "", detailVars(it.details))}`}</li>)
                    ) : (
                      <li key={`${w.code}:${w.ref ?? ""}:${i}`} style={dim}>{t(`projectMove.warning.${w.code}`, warningVars(w.code, w.ref))}</li>
                    ),
                  )}
                </ul>
              )}
              <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                <Checkbox checked={repointDns} onChange={setRepointDns} label={t("projectMove.repointDns")} />
                {p.items.some((i) => i.kind === "application") && (
                  <div>
                    <Checkbox checked={warmBuild} onChange={setWarmBuild} label={t("projectMove.warmBuild")} />
                    <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "4px 0 0 26px", lineHeight: 1.5 }}>{t("projectMove.warmBuildHint")}</p>
                  </div>
                )}
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, flexWrap: "wrap" }}>
                  <span>{t("projectMove.retain.label")}</span>
                  <input type="number" min={0} max={90} value={retainDays} onChange={(e) => setRetainDays(Math.min(90, Math.max(0, Math.trunc(Number(e.target.value) || 0))))} style={{ width: 80, minHeight: 44, boxSizing: "border-box" }} />
                </label>
                <Btn variant="danger" disabled={blockers.length > 0 || unticked || preview.isPending} loading={start.isPending} onClick={() => void onStart()} style={{ minHeight: 44 }}>
                  {start.isPending ? t("projectMove.starting") : t("projectMove.start")}
                </Btn>
              </div>
            </div>
          )}
        </div>
      )}
      {err && <p role="alert" style={note("var(--c-r)")}>{t(moveErrorKey(err))}</p>}
      {earlier.length > 0 && <EarlierMoves moves={earlier} serverName={(id) => (servers.data ?? []).find((x) => x.id === id)?.name ?? id} />}
    </SectionCard>
  );
}
