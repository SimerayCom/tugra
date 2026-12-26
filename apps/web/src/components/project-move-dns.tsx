"use client";

import type { MoveDnsRecord, ProjectMoveDnsStep } from "@tugra/shared";
import { useT } from "../i18n/provider";
import { copyText, stepNeedsAction, ttlLabel } from "../lib/move-dns";
import { formatDateTime } from "../lib/format-time";
import { Badge } from "./ui";
import { CopyBtn } from "./copy-row";

const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "8px 0", display: "flex", flexDirection: "column", gap: 4, minWidth: 0, fontSize: 13 };
const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" };
const row: React.CSSProperties = { display: "flex", gap: "4px 10px", flexWrap: "wrap", alignItems: "center", minWidth: 0 };

const OUTCOME_TONE = { repointed: "ok", already_target: "ok", repointed_back: "ok", manual: "warn", failed: "danger", points_at_target: "danger", review: "warn" } as const;
const TEMP_TONE = { same: "ok", similar: "ok", differs: "danger", unknown: "muted" } as const;
const CERT_TONE = { issued: "ok", pending: "run", waiting_dns: "warn", failed: "danger", skipped: "muted", expired: "muted" } as const;

function RecordLine({ r }: { r: MoveDnsRecord }) {
  const t = useT();
  const text = r.newValue === null ? t("projectMove.dns.recordRemove", { type: r.type, name: r.name, old: r.oldValue ?? "-" }) : r.oldValue === null ? t("projectMove.dns.recordSet", { type: r.type, name: r.name, new: r.newValue }) : t("projectMove.dns.record", { type: r.type, name: r.name, old: r.oldValue, new: r.newValue });
  const ttl = ttlLabel(r.ttl, t("projectMove.dns.ttlAuto"));
  return (
    <div className="mono" data-testid="project-move-dns-record" style={row}>
      <span style={{ overflowWrap: "anywhere" }}>{text}</span>
      {r.proxied === true && <Badge tone="muted">{t("projectMove.dns.proxied")}</Badge>}
      {ttl && <span style={dim}>{t("projectMove.dns.ttl", { ttl })}</span>}
    </div>
  );
}

function Step({ s }: { s: ProjectMoveDnsStep }) {
  const t = useT();
  return (
    <li style={li} data-testid="project-move-dns-step">
      <div style={row}>
        <strong className="mono" style={{ overflowWrap: "anywhere" }}>{s.hostname}</strong>
        {s.outcome && <Badge tone={OUTCOME_TONE[s.outcome]}>{t(`projectMove.dns.outcome.${s.outcome}`)}</Badge>}
        {s.direction === "reverse" && <Badge tone="muted">{t("projectMove.dns.reverse")}</Badge>}
        {s.early && <Badge tone="warn">{t("projectMove.dns.early")}</Badge>}
      </div>
      {s.reason && <div style={dim}>{t(`projectMove.dns.reason.${s.reason}`)}</div>}
      {s.observed && s.observed.length > 0 && <div className="mono" style={dim}>{t("projectMove.dns.observed", { values: s.observed.join(", ") })}</div>}
      {(s.records ?? []).map((r, i) => (
        <RecordLine key={`${r.type}:${r.name}:${i}`} r={r} />
      ))}
      {s.temp && (
        <div style={row} data-testid="project-move-dns-temp">
          <Badge tone={TEMP_TONE[s.temp.verdict]}>{t(`projectMove.dns.temp.${s.temp.verdict}`)}</Badge>
          <span className="mono" style={dim}>
            {t("projectMove.dns.tempTitle", { address: s.temp.address })}:{" "}
            {s.temp.status === null ? t("projectMove.dns.tempNoStatus") : s.temp.baselineStatus === null ? t("projectMove.dns.tempStatusOnly", { status: s.temp.status }) : t("projectMove.dns.tempStatus", { status: s.temp.status, before: s.temp.baselineStatus })}
          </span>
          <span style={dim}>{t(`projectMove.dns.tempCode.${s.temp.code}`)}</span>
        </div>
      )}
      {s.cert && (
        <div style={row} data-testid="project-move-dns-cert">
          <Badge tone={CERT_TONE[s.cert.state]}>{t(`projectMove.dns.cert.${s.cert.state}`)}</Badge>
          {s.cert.reason && <span style={dim}>{t(`projectMove.dns.certReason.${s.cert.reason}`)}</span>}
          {s.cert.probe?.status != null && s.cert.state !== "issued" && <span className="mono" style={dim}>{t("projectMove.dns.probe", { status: s.cert.probe.status })}</span>}
          {s.cert.attempts > 0 && s.cert.state !== "issued" && (
            <span style={dim}>{s.cert.nextAttemptAt ? t("projectMove.dns.certTries", { n: s.cert.attempts, time: formatDateTime(s.cert.nextAttemptAt) }) : t("projectMove.dns.certTriesDone", { n: s.cert.attempts })}</span>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * The DNS part of a project move's report: per name what happened (or what to do), the records with old and new value, the page read by
 * address against the old server's, and the certificate state. A name that needs your action carries the records, and one button copies all.
 */
export function ProjectMoveDns({ steps, phase, actionRequired }: { steps: ProjectMoveDnsStep[]; phase: string; actionRequired?: boolean }) {
  const t = useT();
  const back = steps.some((s) => s.outcome === "points_at_target");
  const todo = phase === "COMPLETED" && !actionRequired && steps.some(stepNeedsAction);
  const text = copyText(steps, t("projectMove.dns.remove"));
  return (
    <>
      {actionRequired && phase === "COMPLETED" && (
        <div role="status" data-testid="project-move-action-required" style={{ margin: "14px 0 4px", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--c-am)", background: "var(--c-el)" }}>
          <strong style={{ fontSize: 13.5 }}>{t("projectMove.report.actionTitle")}</strong>
          <div style={{ fontSize: 12.5, color: "var(--c-tx2)", marginTop: 2 }}>{t("projectMove.report.actionText")}</div>
        </div>
      )}
      {back ? (
        <div role="status" data-testid="project-move-dns-back" style={{ margin: "14px 0 4px", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--c-r)", background: "var(--c-el)" }}>
          <strong style={{ fontSize: 13.5 }}>{t("projectMove.report.dnsBackTitle")}</strong>
          <div style={{ fontSize: 12.5, color: "var(--c-tx2)", marginTop: 2 }}>{t("projectMove.report.dnsBackText")}</div>
        </div>
      ) : todo ? (
        // DNS changes only once the move is verified on the target; before that the old server still answers
        <div role="status" data-testid="project-move-dns-now" style={{ margin: "14px 0 4px", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--c-am)", background: "var(--c-el)" }}>
          <strong style={{ fontSize: 13.5 }}>{t("projectMove.report.dnsNowTitle")}</strong>
          <div style={{ fontSize: 12.5, color: "var(--c-tx2)", marginTop: 2 }}>{t("projectMove.report.dnsNowText")}</div>
        </div>
      ) : (
        <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.report.dnsTitle")}</h4>
      )}
      {text && (
        <div data-testid="project-move-dns-copy">
          <CopyBtn text={text} label={t("projectMove.dns.copy")} />
        </div>
      )}
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {steps.map((s) =>
          s.outcome === undefined ? (
            <li key={s.hostname} style={{ ...li, flexDirection: "row", flexWrap: "wrap" }} className="mono">
              {s.targetIp ? t(s.repointed ? "projectMove.report.dnsDone" : "projectMove.report.dnsPending", { host: s.hostname, ip: s.targetIp }) : t("projectMove.report.dnsNoIp", { host: s.hostname })}
            </li>
          ) : (
            <Step key={s.hostname} s={s} />
          ),
        )}
      </ul>
    </>
  );
}
