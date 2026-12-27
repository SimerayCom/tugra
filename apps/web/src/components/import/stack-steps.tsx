"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleCheck, CircleSlash, CircleX, TriangleAlert, type LucideIcon } from "lucide-react";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { formatBytes, reasonText } from "../../lib/import";
import { recoveryOf } from "../../lib/import-recovery";
import { outcomeOf, portText, stackBlockers, stackChoices, stackRows, targetOf, type StackBlocker, type StackOutcome, type StackPick, type StackRow } from "../../lib/stack-import";
import type { ImportPlan, ImportRemoteKind, ImportServicePreview } from "../../lib/types";
import { useToast } from "../toast";
import { Btn, EmptyState, SectionCard, Spinner } from "../ui";
import { NotMovedList } from "./not-moved-list";
import { CheckInput, NativeSelect } from "@/components/native-controls";

const STEPS = ["choose", "preview", "blockers", "review"] as const;
type Step = (typeof STEPS)[number];

const OUTCOME: Record<StackOutcome, { icon: LucideIcon; color: string; key: string }> = {
  moves: { icon: CircleCheck, color: "var(--c-g)", key: "import.stacks.outcome.moves" },
  changed: { icon: TriangleAlert, color: "var(--c-am)", key: "import.stacks.outcome.changed" },
  "not-moved": { icon: CircleSlash, color: "var(--c-tx3)", key: "import.stacks.outcome.notMoved" },
};

export interface StackServer {
  id: string;
  name: string;
  teamId: string;
  status?: string;
}

/**
 * The steps between "connected" and "running" for a source whose unit is a compose stack: choose the stacks and their servers, see what
 * moves and what does not, clear what blocks the start, then start. Every fact comes from the hub's plan and its per-stack preview.
 */
export function StackSteps({ plan, kind, sourceName, sessionId, servers, teamNames, onApplied, onStartOver, onRecheck, rechecking, onSessionEnded }: {
  plan: ImportPlan;
  kind: ImportRemoteKind;
  sourceName: string;
  sessionId: string;
  /** Servers the user can write to. */
  servers: StackServer[];
  teamNames: Readonly<Record<string, string>>;
  onApplied: (opId: string) => void;
  onStartOver: () => void;
  /** Read the servers and the source again. */
  onRecheck: (notify?: boolean) => void;
  rechecking: boolean;
  onSessionEnded: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const [step, setStep] = useState<Step>("choose");
  const rows = useMemo(() => stackRows(plan), [plan]);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [chosenTarget, setChosenTarget] = useState("");
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const target = servers.some((s) => s.id === chosenTarget) ? chosenTarget : servers[0]?.id ?? "";
  const team = servers.find((s) => s.id === target)?.teamId;
  // one import belongs to one team: a stack can go to another server of that team only
  const teamServers = useMemo(() => servers.filter((s) => s.teamId === team), [servers, team]);
  const pick = useMemo<StackPick>(
    () => ({ selected: new Set(rows.filter((r) => !left.has(r.itemRef)).map((r) => r.itemRef)), target, targets: Object.fromEntries(Object.entries(targets).filter(([, id]) => teamServers.some((s) => s.id === id))) }),
    [rows, left, target, targets, teamServers],
  );
  const choices = useMemo(() => stackChoices(rows, pick, names), [rows, pick, names]);
  const choicesKey = JSON.stringify(choices);

  const preview = useQuery({
    enabled: step !== "choose" && pick.selected.size > 0,
    queryKey: ["import-stacks-preview", sessionId, plan.planHash, choicesKey],
    queryFn: () => api.previewImportServices({ sessionId, sourceKind: kind, choices, itemRefs: rows.map((r) => r.itemRef) }),
    staleTime: 0,
    retry: false,
  });
  const cards = useMemo(() => preview.data?.services ?? [], [preview.data]);
  const blockers = useMemo(() => stackBlockers(cards, pick, servers), [cards, pick, servers]);
  const ended = preview.isError && recoveryOf(preview.error) === "session_ended";
  useEffect(() => {
    if (ended) onSessionEnded();
  }, [ended, onSessionEnded]);

  const start = useMutation({
    mutationFn: () => api.importApply({ sourceKind: kind, sessionId, targetServerId: target, planHash: plan.planHash, serviceChoices: choices, ignoreStoredMapping: true }),
    onSuccess: (r) => onApplied(r.opId),
    onError: (e) => {
      const recovery = recoveryOf(e);
      if (recovery === "session_ended") return onSessionEnded();
      if (recovery === "plan_changed") {
        toast(t("import.recover.planChanged"), "error");
        onRecheck(true);
        return setStep("preview"); // what was reviewed is no longer what would run
      }
      toast((e as Error).message, "error");
    },
  });

  const checkAgain = () => {
    onRecheck();
    void preview.refetch();
  };
  const toggle = (refs: string[], on: boolean) =>
    setLeft((prev) => {
      const next = new Set(prev);
      for (const r of refs) if (on) next.delete(r);
      else next.add(r);
      return next;
    });

  const notMoved = plan.notMoved ?? [];
  const at = STEPS.indexOf(step);
  const head = (
    <ol aria-label={t("import.stacks.stepsLabel")} style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", listStyle: "none", margin: "0 0 14px", padding: 0, fontSize: 12 }}>
      {STEPS.map((s, i) => (
        <li key={s} aria-current={s === step ? "step" : undefined} style={{ color: s === step ? "var(--c-tx)" : "var(--c-tx3)", fontWeight: s === step ? 600 : 400 }}>
          {i + 1}. {t(`import.stacks.step.${s}`)}
        </li>
      ))}
    </ol>
  );
  const nav = (primary: React.ReactNode) => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 16 }}>
      {primary}
      {at > 0 && <Btn variant="ghost" onClick={() => setStep(STEPS[at - 1])}>{t("import.stacks.back")}</Btn>}
    </div>
  );

  if (rows.length === 0) {
    return (
      <SectionCard title={t("import.stacks.nothingTitle")} style={{ padding: 20, maxWidth: 720, marginBottom: 0 }}>
        <EmptyState action={<div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}><Btn onClick={() => onRecheck(true)} loading={rechecking}>{t("import.recover.readAgain")}</Btn><Btn variant="ghost" onClick={onStartOver}>{t("import.startOver")}</Btn></div>}>
          {t("import.stacks.nothing", { source: sourceName })}
        </EmptyState>
        <Warnings items={plan.warnings} />
        {notMoved.length > 0 && <><h4 style={h4}>{t("import.stacks.notMovedTitle", { n: notMoved.length })}</h4><NotMovedList rows={notMoved} /></>}
      </SectionCard>
    );
  }

  const waiting = step !== "choose" && !preview.isError && (preview.isPending || preview.isFetching);
  const failed = step !== "choose" && preview.isError && !ended;

  return (
    <SectionCard
      title={t(`import.stacks.title.${step}`)}
      right={
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Btn variant="ghost" onClick={() => onRecheck(true)} loading={rechecking}>{t("import.recover.readAgain")}</Btn>
          <Btn variant="ghost" onClick={onStartOver}>{t("import.startOver")}</Btn>
        </div>
      }
      style={{ padding: 20, maxWidth: 720, marginBottom: 0 }}
    >
      {head}
      {waiting && <div role="status" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}><Spinner /> {t("import.stacks.reading", { source: sourceName })}</div>}
      {failed && (
        <>
          <p role="alert" style={{ fontSize: 13, color: "var(--c-r)", margin: 0, overflowWrap: "anywhere" }}>{t("import.stacks.readFailed", { source: sourceName })} {(preview.error as Error).message}</p>
          {nav(<Btn onClick={() => void preview.refetch()}>{t("import.stacks.checkAgain")}</Btn>)}
        </>
      )}

      {step === "choose" && (
        <>
          <Warnings items={plan.warnings} />
          {servers.length === 0 ? (
            <p role="alert" style={{ fontSize: 13, color: "var(--c-am)", margin: "0 0 12px" }}>{t("import.review.noTarget")}</p>
          ) : (
            <>
              <label htmlFor="stack-target" style={lbl}>{t("import.stacks.target")}</label>
              <ServerSelect id="stack-target" servers={servers} value={target} onChange={setChosenTarget} teamNames={teamNames} />
            </>
          )}
          {[...new Set(rows.map((r) => r.env))].map((env) => {
            const list = rows.filter((r) => r.env === env);
            const on = list.filter((r) => pick.selected.has(r.itemRef)).length;
            return (
              <fieldset key={env} style={{ border: 0, padding: 0, margin: "16px 0 0", minWidth: 0 }}>
                <legend style={{ padding: 0, width: "100%" }}>
                  <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
                    <CheckInput checked={on === list.length} ref={(el) => { if (el) el.indeterminate = on > 0 && on < list.length; }} onChange={(e) => toggle(list.map((r) => r.itemRef), e.target.checked)} />
                    <span style={{ overflowWrap: "anywhere" }}>{list[0].envName}</span>
                  </label>
                </legend>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {list.map((r) => (
                    <div key={r.itemRef} style={cardBox}>
                      <label style={{ display: "flex", gap: 10, alignItems: "center", flex: "1 1 220px", minHeight: 44, minWidth: 0, cursor: "pointer" }}>
                        <CheckInput checked={pick.selected.has(r.itemRef)} onChange={(e) => toggle([r.itemRef], e.target.checked)} style={{ flexShrink: 0 }} />
                        <span style={{ minWidth: 0 }}>
                          <span style={{ display: "block", fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{r.name}</span>
                          <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}><Counts row={r} /></span>
                        </span>
                      </label>
                      {pick.selected.has(r.itemRef) && teamServers.length > 1 && (
                        <span style={{ flex: "0 1 200px" }}>
                          <ServerSelect label={t("import.stacks.targetOf", { name: r.name })} servers={teamServers} value={targetOf(pick, r.itemRef)} onChange={(id) => setTargets((p) => ({ ...p, [r.itemRef]: id }))} teamNames={teamNames} />
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </fieldset>
            );
          })}
          {notMoved.length > 0 && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "14px 0 0" }}>{t(notMoved.length === 1 ? "import.stacks.notMovedHint_one" : "import.stacks.notMovedHint_other", { n: notMoved.length })}</p>}
          {nav(<Btn onClick={() => setStep("preview")} disabled={pick.selected.size === 0 || !target}>{t("import.stacks.continue")}</Btn>)}
        </>
      )}

      {step === "preview" && !waiting && !failed && (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {cards.filter((c) => pick.selected.has(c.itemRef)).map((c) => <PreviewCard key={c.itemRef} card={c} server={servers.find((s) => s.id === targetOf(pick, c.itemRef))?.name ?? ""} />)}
          </div>
          <LeftOut rows={rows.filter((r) => !pick.selected.has(r.itemRef))} />
          {notMoved.length > 0 && <><h4 style={h4}>{t("import.stacks.notMovedTitle", { n: notMoved.length })}</h4><NotMovedList rows={notMoved} /></>}
          {nav(<Btn onClick={() => setStep("blockers")}>{t("import.stacks.continue")}</Btn>)}
        </>
      )}

      {step === "blockers" && !waiting && !failed && (
        <>
          {blockers.length === 0 ? (
            <p role="status" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: 0 }}><CircleCheck size={16} color="var(--c-g)" aria-hidden /> {t("import.stacks.noBlockers")}</p>
          ) : (
            <ul data-testid="stack-blockers" style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 8 }}>
              {blockers.map((b, i) => (
                <li key={i} style={{ ...cardBox, alignItems: "flex-start" }}>
                  <CircleX size={16} color="var(--c-r)" aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
                  <span style={{ flex: "1 1 220px", minWidth: 0, fontSize: 13, overflowWrap: "anywhere" }}>
                    <BlockerText b={b} />
                    {b.code === "name" && (
                      <span style={{ display: "block", marginTop: 8 }}>
                        <label htmlFor={`stack-name-${i}`} style={lbl}>{t("import.stacks.newName")}</label>
                        <NameInput id={`stack-name-${i}`} value={names[b.itemRef] ?? b.name} onSave={(v) => setNames((p) => ({ ...p, [b.itemRef]: v }))} />
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "12px 0 0" }}>{t("import.stacks.portsHint")}</p>
          {nav(blockers.length ? <Btn onClick={checkAgain} loading={rechecking}>{t("import.stacks.checkAgain")}</Btn> : <Btn onClick={() => setStep("review")}>{t("import.stacks.continue")}</Btn>)}
        </>
      )}

      {step === "review" && !waiting && !failed && (
        <>
          <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", fontSize: 13 }}>
            {rows.filter((r) => pick.selected.has(r.itemRef)).map((r) => (
              <li key={r.itemRef} style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", padding: "8px 0", borderBottom: "1px solid var(--c-bd)" }}>
                <span style={{ flex: "1 1 180px", fontWeight: 600, overflowWrap: "anywhere" }}>{names[r.itemRef] || r.name}</span>
                <span style={{ flex: "1 1 180px", color: "var(--c-tx2)" }}>{t("import.stacks.goesTo", { server: servers.find((s) => s.id === targetOf(pick, r.itemRef))?.name ?? "" })}</span>
                <span style={{ flex: "1 1 180px", color: "var(--c-tx3)" }}><Counts row={r} /></span>
              </li>
            ))}
          </ul>
          <h4 style={h4}>{t("import.stacks.stopsTitle")}</h4>
          <p style={{ fontSize: 13, margin: 0, lineHeight: 1.5 }}>{t("import.stacks.stops", { source: sourceName })}</p>
          {rows.some((r) => pick.selected.has(r.itemRef) && r.volumes > 0) && <p style={{ fontSize: 13, margin: "6px 0 0", lineHeight: 1.5 }}>{t("import.stacks.stopsData")}</p>}
          <p style={{ fontSize: 13, fontWeight: 600, margin: "10px 0 0" }}>{t("import.stacks.sourceKept")}</p>
          {nav(<Btn onClick={() => start.mutate()} loading={start.isPending} disabled={blockers.length > 0 || rechecking}>{t("import.stacks.start")}</Btn>)}
        </>
      )}
    </SectionCard>
  );
}

function Warnings({ items }: { items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <ul role="note" style={{ margin: "0 0 14px", padding: 0, listStyle: "none", fontSize: 13 }}>
      {items.map((w) => (
        <li key={w} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}><TriangleAlert size={16} color="var(--c-am)" aria-hidden style={{ flexShrink: 0, marginTop: 2 }} /> <span>{w}</span></li>
      ))}
    </ul>
  );
}

function Counts({ row }: { row: StackRow }) {
  const t = useT();
  const containers = t(row.containers === 1 ? "import.stacks.containers_one" : "import.stacks.containers_other", { n: row.containers });
  if (row.volumes === 0) return <>{containers}</>;
  const volumes = t(row.volumes === 1 ? "import.stacks.volumes_one" : "import.stacks.volumes_other", { n: row.volumes });
  return <>{`${containers} · ${volumes} · ${row.bytes === null ? t("import.stacks.sizeUnknown") : formatBytes(row.bytes)}`}</>;
}

function ServerSelect({ id, label, servers, value, onChange, teamNames }: { id?: string; label?: string; servers: StackServer[]; value: string; onChange: (id: string) => void; teamNames: Readonly<Record<string, string>> }) {
  const t = useT();
  const teams = [...new Set(servers.map((s) => s.teamId))];
  const option = (s: StackServer) => <option key={s.id} value={s.id}>{s.status === "ONLINE" ? s.name : t("import.stacks.serverOffline", { name: s.name })}</option>;
  return (
    <NativeSelect id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} style={field}>
      {teams.length > 1 ? teams.map((tid) => <optgroup key={tid} label={teamNames[tid] ?? tid}>{servers.filter((s) => s.teamId === tid).map(option)}</optgroup>) : servers.map(option)}
    </NativeSelect>
  );
}

/** A name is sent once the field is left (or Enter), so the hub is not asked for every letter. */
function NameInput({ id, value, onSave }: { id: string; value: string; onSave: (v: string) => void }) {
  const [text, setText] = useState(value);
  return <input id={id} value={text} maxLength={63} autoComplete="off" spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() && text !== value && onSave(text)} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} style={field} />;
}

function BlockerText({ b }: { b: StackBlocker }) {
  const t = useT();
  switch (b.code) {
    case "offline": return <>{t("import.stacks.blocker.offline", { server: b.server })}</>;
    case "port": return <>{b.usedBy ? t("import.stacks.blocker.portBy", { port: b.port, server: b.server, by: b.usedBy, name: b.name }) : t("import.stacks.blocker.port", { port: b.port, server: b.server, name: b.name })}</>;
    case "name": return <>{t("import.stacks.blocker.name", { name: b.name })}</>;
    case "files": return <>{t("import.stacks.blocker.files", { name: b.name, files: b.files.join(", ") })}</>;
    case "variables": return <>{b.keys.length ? t("import.stacks.blocker.variables", { name: b.name, keys: b.keys.join(", ") }) : t("import.stacks.blocker.variablesAll", { name: b.name })}</>;
    default: return <>{t("import.stacks.blocker.refused", { name: b.name })}</>;
  }
}

function LeftOut({ rows }: { rows: StackRow[] }) {
  const t = useT();
  if (rows.length === 0) return null;
  return (
    <>
      <h4 style={h4}>{t("import.stacks.leftOutTitle", { n: rows.length })}</h4>
      <p style={{ fontSize: 13, color: "var(--c-tx2)", margin: 0, overflowWrap: "anywhere" }}>{rows.map((r) => r.name).join(", ")}</p>
    </>
  );
}

function PreviewCard({ card, server }: { card: ImportServicePreview; server: string }) {
  const t = useT();
  const o = OUTCOME[outcomeOf(card)];
  const Icon = o.icon;
  const vars = [...card.env.resolved, ...card.env.missing];
  const row = (title: string, body: React.ReactNode) => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", fontSize: 13 }}>
      <span style={{ flex: "0 0 96px", color: "var(--c-tx3)", fontSize: 12 }}>{title}</span>
      <span style={{ flex: "1 1 200px", minWidth: 0, overflowWrap: "anywhere" }}>{body}</span>
    </div>
  );
  const none = <span style={{ color: "var(--c-tx3)" }}>{t("import.none")}</span>;
  return (
    <article aria-label={card.name} style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <h4 style={{ margin: 0, fontSize: 14, flex: "1 1 160px", overflowWrap: "anywhere" }}>{card.name}</h4>
        <span style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 12, fontWeight: 600, color: o.color }}><Icon size={14} aria-hidden /> {t(o.key)}</span>
      </div>
      {row(t("import.stacks.col.server"), server)}
      {row(t("import.stacks.col.containers"), <span className="mono">{card.members.map((m) => m.name).join(", ")}</span>)}
      {row(t("import.stacks.col.volumes"), card.volumes.length === 0 ? none : card.volumes.map((v) => <span key={v.key} style={{ display: "block" }}><span className="mono">{v.key}</span> <span style={{ color: "var(--c-tx3)" }}>{v.bytes === undefined ? t("import.stacks.sizeUnknown") : formatBytes(v.bytes)}</span></span>))}
      {row(t("import.stacks.col.variables"), vars.length === 0 ? none : <span className="mono">{vars.map((k) => <span key={k} style={{ display: "block" }}>{k} <span aria-hidden style={{ color: "var(--c-tx3)" }}>••••••</span></span>)}</span>)}
      {row(t("import.stacks.col.ports"), card.ports?.length ? <span className="mono">{card.ports.map(portText).join(", ")}</span> : none)}
      {row(t("import.stacks.col.domains"), card.domains.length ? <span className="mono">{card.domains.map((d) => d.hostname).join(", ")}</span> : none)}
      {(card.notCarried.length > 0 || card.blockers.length > 0) &&
        row(
          t("import.stacks.col.changes"),
          <ul style={{ margin: 0, paddingLeft: 16 }}>
            {card.notCarried.map((n, i) => <li key={`${n.field}-${i}`}><span className="mono">{n.field}</span>: {reasonText(t, n)}</li>)}
            {card.blockers.map((b) => <li key={b.code} style={{ color: "var(--c-r)" }}>{b.message}</li>)}
          </ul>,
        )}
    </article>
  );
}

const h4: React.CSSProperties = { fontSize: 13, fontWeight: 600, margin: "18px 0 4px" };
const lbl: React.CSSProperties = { display: "block", fontSize: 12, color: "var(--c-tx3)", margin: "0 0 4px" };
const cardBox: React.CSSProperties = { display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 12px" };
const field: React.CSSProperties = { width: "100%", maxWidth: 360, minHeight: 44, padding: "7px 9px", fontSize: 16, background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx)", fontFamily: "inherit" };
