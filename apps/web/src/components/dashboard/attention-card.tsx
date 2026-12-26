"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { SEVERITIES, attentionHref, attentionText } from "../../lib/attention";
import { hubNow } from "../../lib/clock-skew";
import { LIST_LIMIT, limitRows } from "../../lib/dashboard-lists";
import { relativeTime } from "../../lib/fleet";
import { formatDateTime } from "../../lib/format-time";
import type { AttentionItem, AttentionSeverity, Attention } from "../../lib/types";
import { warningText } from "../../hooks/useHubHealth";
import { useLoadError } from "../../hooks/useLoadError";
import { useT } from "../../i18n/provider";
import { Menu } from "../menu";
import { SkeletonTable } from "../skeleton";
import { SeverityMark, type Severity } from "../status-parts";
import { Btn, Card, LinkBtn } from "../ui";
import { DashCard } from "./dash-card";

const POLL_MS = 60_000;
const TONE: Record<AttentionSeverity, Severity> = { down: "danger", failed: "danger", at_risk: "warn", heads_up: "info" };

function textButton(label: string, onClick: () => void, expanded: boolean, controls?: string) {
  return (
    <button type="button" className="tg-link" onClick={onClick} aria-expanded={expanded} aria-controls={controls} style={{ background: "none", border: "none", padding: "4px 0", cursor: "pointer", font: "inherit", fontSize: 12, fontWeight: 500 }}>
      {label}
    </button>
  );
}

/** One line: how bad, what, one sentence and since when; the way to act at the end, below on a phone. */
function Line({ mark, name, age, children, actions, below }: { mark?: ReactNode; name: ReactNode; age?: string | null; children?: ReactNode; actions?: ReactNode; below?: ReactNode }) {
  return (
    <li className="tg-attention-row">
      <div className="tg-attention-main">
        <div style={{ flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2px 10px" }}>
            {mark}
            <span style={{ fontSize: 14, fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" }}>{name}</span>
          </div>
          {(children || age) && (
            <span style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5, overflowWrap: "anywhere" }}>
              {children}
              {age && <span style={{ color: "var(--c-tx3)" }}>{children ? " · " : ""}{age}</span>}
            </span>
          )}
        </div>
        {actions && <div className="tg-attention-actions">{actions}</div>}
      </div>
      {below}
    </li>
  );
}

const nameLink = (href: string, text: string) => <Link href={href} style={{ color: "var(--c-tx)", textDecoration: "none" }}>{text}</Link>;

/** The dashboard's "Needs attention" card: one list from the hub, worst first. */
export function AttentionCard({ teamId }: { teamId: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [all, setAll] = useState(false);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const q = useQuery({ queryKey: ["attention", teamId ?? ""], queryFn: () => api.getAttention(teamId ?? undefined), refetchInterval: POLL_MS });
  const snooze = useMutation({
    mutationFn: (v: { keys: string[]; days: 0 | 1 | 7 }) => api.snoozeAttention(v),
    onSettled: () => qc.invalidateQueries({ queryKey: ["attention"] }),
  });
  const a = q.data;
  const load = useLoadError(q);
  const title = t("attention.title");

  if (!a) {
    return (
      <DashCard id="attention" title={title}>
        {load.error ? (
          <Card style={{ padding: 14, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 12px", fontSize: 13 }}>
            <SeverityMark severity="unknown" />
            <span role="alert" style={{ flex: "1 1 220px" }}>{t("attention.error")}</span>
            <Btn variant="ghost" onClick={load.retry}>{t("attention.retry")}</Btn>
          </Card>
        ) : (
          <SkeletonTable rows={2} />
        )}
      </DashCard>
    );
  }

  const checked = relativeTime(new Date(hubNow(q.dataUpdatedAt)).toISOString(), t);
  const label = (i: AttentionItem) => (i.kind === "update_failed" ? t("attention.tugraUpdate") : i.kind === "hub_health" ? t("attention.hub") : i.name);
  const sentence = (i: AttentionItem) => {
    if (i.warning) return warningText(t, i.warning);
    const [key, vars] = attentionText(i);
    return t(`attention.one.${key}`, vars);
  };
  const menu = (name: string, keys: string[]) => (
    <Menu
      label={t("attention.options", { name })}
      items={[
        { key: "day", label: t("attention.snoozeDay"), disabled: snooze.isPending, onSelect: () => snooze.mutate({ keys, days: 1 }) },
        { key: "week", label: t("attention.snoozeWeek"), disabled: snooze.isPending, onSelect: () => snooze.mutate({ keys, days: 7 }) },
      ]}
    />
  );
  const line = (i: AttentionItem, severity?: AttentionSeverity) => (
    <Line
      key={i.key}
      mark={severity && <SeverityMark severity={TONE[severity]} label={t(`attention.severity.${severity}`)} />}
      name={nameLink(attentionHref(i), label(i))}
      age={i.since ? relativeTime(i.since, t) : null}
      actions={<>{i.canAct && <LinkBtn variant="ghost" href={attentionHref(i)}>{t(`attention.action.${i.kind}`)}</LinkBtn>}{menu(label(i), [i.key])}</>}
    >
      {sentence(i)}
    </Line>
  );
  const { shown } = limitRows(a.rows, all ? a.rows.length : LIST_LIMIT);
  const counts = SEVERITIES.filter((s) => a.counts[s] > 0);

  return (
    <DashCard
      id="attention"
      title={title}
      right={
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2px 12px" }}>
          {counts.map((s) => <SeverityMark key={s} severity={TONE[s]} label={t(`attention.count.${s}`, { n: a.counts[s] })} />)}
        </div>
      }
    >
      {q.isError && <p role="status" style={{ margin: "0 0 8px", fontSize: 12, color: "var(--c-am)" }}>{t("attention.stale", { when: checked })}</p>}
      {(a.rows.length > 0 || a.unread.length > 0) && (
        <ul className="tg-attention">
          {shown.map((r) => (r.total === 1 ? line(r.items[0], r.severity) : <Group key={r.kind} row={r} line={line} menu={menu} />))}
          {a.unread.map((s) => <Line key={s} mark={<SeverityMark severity="unknown" />} name={t(`attention.unread.${s}`)}>{t("attention.unreadWhy")}</Line>)}
        </ul>
      )}
      {a.rows.length === 0 && (
        <p role="status" style={{ margin: a.unread.length ? "8px 0 0" : 0, padding: "10px 0", fontSize: 13, color: "var(--c-tx2)", display: "flex", alignItems: "center", gap: 8 }}>
          {a.unread.length === 0 && !q.isError && <span aria-hidden style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--c-g-mark)", flexShrink: 0 }} />}
          <span>{t(a.unread.length ? "attention.allGoodElse" : "attention.allGood")} {t("attention.checked", { when: checked })}</span>
        </p>
      )}
      {(a.rows.length > LIST_LIMIT || a.snoozed.length > 0) && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 16px", marginTop: 6 }}>
          {a.rows.length > LIST_LIMIT && textButton(all ? t("attention.showFewer") : t("attention.showAll", { n: a.rows.length }), () => setAll((v) => !v), all)}
          {a.snoozed.length > 0 && textButton(t("attention.snoozed", { n: a.snoozed.length }), () => setSnoozedOpen((v) => !v), snoozedOpen)}
        </div>
      )}
      {snoozedOpen && a.snoozed.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <p style={{ margin: "0 0 6px", fontSize: 12, color: "var(--c-tx3)" }}>{t("attention.snoozedWhy")}</p>
          <ul className="tg-attention" aria-label={t("attention.snoozed", { n: a.snoozed.length })}>
            {a.snoozed.map((i) => (
              <Line key={i.key} name={nameLink(attentionHref(i), label(i))} age={i.until ? t("attention.until", { when: formatDateTime(i.until) }) : null} actions={<Btn variant="ghost" disabled={snooze.isPending} onClick={() => snooze.mutate({ keys: [i.key], days: 0 })}>{t("attention.unsnooze")}</Btn>}>
                {sentence(i)}
              </Line>
            ))}
          </ul>
        </div>
      )}
    </DashCard>
  );
}

/** Three or more of a kind in one line that opens. */
function Group({ row, line, menu }: { row: Attention["rows"][number]; line: (i: AttentionItem) => ReactNode; menu: (name: string, keys: string[]) => ReactNode }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const title = t(`attention.many.${row.kind}`, { n: row.total });
  const rest = row.total - row.items.length;
  return (
    <Line
      mark={<SeverityMark severity={TONE[row.severity]} label={t(`attention.severity.${row.severity}`)} />}
      name={title}
      actions={
        <>
          <Btn variant="ghost" aria-expanded={open} aria-controls={id} aria-label={`${open ? t("attention.hide") : t("attention.show", { n: row.total })}: ${title}`} onClick={() => setOpen((v) => !v)}>
            {open ? t("attention.hide") : t("attention.show", { n: row.total })}
          </Btn>
          {menu(title, row.items.map((i) => i.key))}
        </>
      }
      below={
        <div id={id} hidden={!open}>
          {open && (
            <>
              <ul className="tg-attention tg-attention-nested" aria-label={title}>{row.items.map((i) => line(i))}</ul>
              {rest > 0 && <p style={{ margin: "6px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("attention.more", { n: rest })}</p>}
            </>
          )}
        </div>
      }
    />
  );
}
