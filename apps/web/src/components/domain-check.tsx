"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronDown, CircleCheck, CircleDashed, CircleHelp, CircleMinus, CircleX, Copy, Globe, Info, TriangleAlert, type LucideIcon } from "lucide-react";
import { useT } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { domainCheckHref, fixFor, openAtFirst, STATUS_COLOR } from "../lib/domain-check";
import { formatDateTime } from "../lib/format-time";
import type { DiagnosisStatus, DomainDiagnosis } from "../lib/types";
import { useToast } from "./toast";
import { Btn, EmptyState, SectionCard, Spinner } from "./ui";
import { Button } from "@/components/shadcn/button";
import { NativeSelect } from "@/components/native-controls";

const ICON: Record<DiagnosisStatus, LucideIcon> = { ok: CircleCheck, info: Info, warning: TriangleAlert, failed: CircleX, unknown: CircleHelp, waiting: CircleDashed, skipped: CircleMinus };

/** One domain followed from the visitor to the app: the first broken step is open, with what was expected, what was found and one thing to do. */
export function DomainCheck({ app, hostname, onHostname }: { app: { id: string; canWrite?: boolean; domain: string | null }; hostname?: string; onHostname: (h: string) => void }) {
  const t = useT();
  const toast = useToast();
  const check = useQuery({
    queryKey: ["domain-check", app.id, hostname ?? ""],
    queryFn: () => api.diagnoseDomain(app.id, hostname),
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity, // looked at when asked, not in the background
  });
  const [open, setOpen] = useState<string | null>(null);
  const d = check.data;
  useEffect(() => {
    if (d) setOpen(openAtFirst(d));
  }, [d]);
  const again = () => void check.refetch();
  const retry = useMutation({
    mutationFn: (host: string) => api.retryDomainCertificate(app.id, host),
    onSuccess: (r) => {
      if (r.state === "asked") toast(t("domains.check.retry.asked"), "success");
      else if (r.state === "issued") again();
      else toast(r.reason === "limit" && r.nextAttemptAt ? t("domains.check.nextAttempt", { time: formatDateTime(r.nextAttemptAt) }) : t(`domains.check.retry.${r.reason ?? "limit"}`), "error");
    },
    onError: (e) => toast(e instanceof Error ? e.message : t("errors.errorDesc"), "error"),
  });

  if (!app.domain && check.isError) return <SectionCard><EmptyState icon={Globe}>{t("domains.check.empty")}</EmptyState></SectionCard>;
  if (check.isError) {
    return (
      <SectionCard>
        <p role="alert" style={{ fontSize: 13, color: "var(--c-r)", margin: "0 0 12px" }}>{check.error instanceof ApiError ? check.error.message : t("domains.check.failedToCheck")}</p>
        <Btn onClick={again} loading={check.isFetching}>{t("domains.check.again")}</Btn>
      </SectionCard>
    );
  }
  if (!d) return <SectionCard><div role="status" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}><Spinner /> {t("domains.check.checking")}</div></SectionCard>;

  const at = d.steps.findIndex((s) => s.key === d.failedStep);
  const headline = d.result === "ok" ? t("domains.check.allGood") : at >= 0 ? t("domains.check.failedAt", { n: at + 1, total: d.steps.length }) : t("domains.check.partial");
  const HeadIcon = ICON[d.result === "ok" ? "ok" : at >= 0 ? "failed" : "warning"];
  // the retry's own answer is newer than the check on screen, for the name it was about
  const answer = retry.variables === d.hostname ? retry.data : undefined;
  const nextAttempt = answer?.state === "asked" || answer?.reason === "limit" ? answer.nextAttemptAt : d.nextAttemptAt;
  const fix = app.canWrite ? fixFor(d) : "checkAgain"; // looking changes nothing, so anyone may look again
  const copyRecords = () => void copyText(d.records.map((r) => `${r.name}\t${r.type}\t${r.content}`).join("\n")).then(() => toast(t("domains.check.copied"), "success"));

  const actions = (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 14 }}>
      {fix === "copyRecord" && <Btn icon={Copy} onClick={copyRecords}>{t("domains.check.fix.copyRecord")}</Btn>}
      {fix === "retryCertificate" && <Btn onClick={() => retry.mutate(d.hostname)} loading={retry.isPending && retry.variables === d.hostname} disabled={!!nextAttempt && new Date(nextAttempt).getTime() > Date.now()}>{t("domains.check.fix.retryCertificate")}</Btn>}
      {fix === "addCertificate" && <LinkBtn href={`/apps/${app.id}?section=domains`}>{t("domains.check.fix.addCertificate")}</LinkBtn>}
      {fix === "openDomains" && <LinkBtn href={`/apps/${app.id}?section=domains`}>{t("domains.check.fix.openDomains")}</LinkBtn>}
      {fix === "openApp" && <LinkBtn href={`/apps/${app.id}`}>{t("domains.check.fix.openApp")}</LinkBtn>}
      {fix !== "checkAgain" && <Btn variant="ghost" onClick={again} loading={check.isFetching}>{t("domains.check.again")}</Btn>}
      {fix === "checkAgain" && <Btn onClick={again} loading={check.isFetching}>{t("domains.check.again")}</Btn>}
      {app.canWrite && d.special === "no_dns_token" && <Link href={`/apps/${app.id}?section=domains`} className="tg-link" style={{ fontSize: 13, alignSelf: "center" }}>{t("domains.check.fix.connectDns")}</Link>}
    </div>
  );
  const limit = nextAttempt && new Date(nextAttempt).getTime() > Date.now() ? <p style={{ fontSize: 13, margin: "10px 0 0" }}>{t("domains.check.nextAttempt", { time: formatDateTime(nextAttempt) })}</p> : null;

  return (
    <SectionCard style={{ padding: 16 }}>
      {d.hostnames.length > 1 && (
        <div style={{ marginBottom: 14 }}>
          <label htmlFor="domain-check-host" style={{ display: "block", fontSize: 12, color: "var(--c-tx3)", marginBottom: 4 }}>{t("domains.domain")}</label>
          <NativeSelect id="domain-check-host" value={d.hostname} onChange={(e) => onHostname(e.target.value)} style={{ width: "100%", maxWidth: 360, minHeight: 44, padding: "7px 9px", fontSize: 16, background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx)", fontFamily: "inherit" }}>
            {d.hostnames.map((h) => <option key={h} value={h}>{h}</option>)}
          </NativeSelect>
        </div>
      )}
      <div role="status" style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
        <HeadIcon size={20} aria-hidden color={STATUS_COLOR[d.result === "ok" ? "ok" : at >= 0 ? "failed" : "warning"]} style={{ flexShrink: 0, marginTop: 2 }} />
        <div style={{ minWidth: 0 }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>{headline}</h2>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" }}><span className="mono">{d.hostname}</span> · {t("domains.check.checkedAt", { time: formatDateTime(d.checkedAt) })}</div>
        </div>
      </div>
      {d.special && <p data-testid="domain-special" style={{ fontSize: 13, lineHeight: 1.5, margin: "12px 0 0" }}>{t(`domains.check.special.${d.special}`)}{d.sslMode ? ` ${t("domains.check.sslMode", { mode: d.sslMode })}` : ""}</p>}
      {d.pq && (
        <p data-testid="domain-pq" style={{ fontSize: 13, lineHeight: 1.5, margin: "12px 0 0" }}>
          {t(`domains.check.pq.${d.pq.answer}`)}{d.pq.edge ? ` ${t("domains.check.pq.edge")}` : ""}
        </p>
      )}
      {at < 0 && actions}
      <ol style={{ margin: "16px 0 0", padding: 0, listStyle: "none" }}>
        {d.steps.map((s, i) => {
          const Icon = ICON[s.status];
          const isOpen = open === s.key;
          const failed = s.key === d.failedStep;
          const waitsFor = d.steps.findIndex((x) => x.status === "failed" || (x.key === "record" && x.status === "unknown")) + 1;
          return (
            <li key={s.key} style={{ borderTop: "1px solid var(--c-bd)" }}>
              <Button variant="ghost" aria-expanded={isOpen} aria-controls={`step-${s.key}`} onClick={() => setOpen(isOpen ? null : s.key)} className="h-auto min-h-12 w-full shrink cursor-pointer justify-start gap-2.5 px-0 py-2 text-left font-normal whitespace-normal">
                <Icon size={16} aria-hidden color={STATUS_COLOR[s.status]} style={{ flexShrink: 0 }} />
                <span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: failed ? 600 : 400 }}>{i + 1}. {t(`domains.check.step.${s.key}`)}</span>
                <span style={{ fontSize: 12, color: STATUS_COLOR[s.status], textAlign: "right" }}>{s.status === "waiting" ? t("domains.check.waitingFor", { n: waitsFor }) : t(`domains.check.status.${s.status}`)}</span>
                <ChevronDown size={14} aria-hidden color="var(--c-tx3)" style={{ flexShrink: 0, transform: isOpen ? "rotate(180deg)" : undefined }} />
              </Button>
              {isOpen && (
                <div id={`step-${s.key}`} style={{ padding: "0 0 14px 26px", fontSize: 13, lineHeight: 1.5 }}>
                  <p style={{ margin: 0 }}>{s.status === "waiting" ? t("domains.check.waitingFor", { n: waitsFor }) : t(`domains.check.code.${s.code}`)}</p>
                  <Values label={t("domains.check.expected")} values={s.expected} />
                  <Values label={t("domains.check.found")} values={s.found} />
                  {s.key === "certificate" && d.certificate && <Certificate c={d.certificate} />}
                  {failed && d.records.length > 0 && <Records rows={d.records} />}
                  {failed && limit}
                  {failed && actions}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </SectionCard>
  );
}

/** The app's "Check domain" link; the domain list uses it too. */
export function CheckDomainLink({ appId, hostname }: { appId: string; hostname?: string }) {
  const t = useT();
  return <Link href={domainCheckHref(appId, hostname)} className="tg-link" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", minHeight: 32, whiteSpace: "nowrap" }}>{t("domains.check.link")}</Link>;
}

function LinkBtn({ href, children }: { href: string; children: React.ReactNode }) {
  const router = useRouter();
  return <Btn onClick={() => router.push(href)}>{children}</Btn>;
}

function Values({ label, values }: { label: string; values: string[] }) {
  if (values.length === 0) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", marginTop: 6 }}>
      <span style={{ flex: "0 0 80px", color: "var(--c-tx3)", fontSize: 12 }}>{label}</span>
      <span className="mono" style={{ flex: "1 1 200px", minWidth: 0, overflowWrap: "anywhere" }}>{values.join(", ")}</span>
    </div>
  );
}

function Certificate({ c }: { c: NonNullable<DomainDiagnosis["certificate"]> }) {
  const t = useT();
  return (
    <>
      <Values label={t("domains.issuer")} values={c.issuer ? [c.issuer] : []} />
      <Values label={t("domains.check.validTo")} values={c.validTo ? [formatDateTime(c.validTo)] : []} />
      <Values label={t("domains.check.names")} values={c.names} />
    </>
  );
}

function Records({ rows }: { rows: DomainDiagnosis["records"] }) {
  const t = useT();
  return (
    <div data-testid="dns-records" style={{ marginTop: 10, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, display: "flex", flexDirection: "column", gap: 10 }}>
      {rows.map((r) => (
        <div key={`${r.type}-${r.content}`}>
          <Values label={t("domains.check.recordType")} values={[r.type]} />
          <Values label={t("domains.check.recordName")} values={[r.name]} />
          <Values label={t("domains.check.recordValue")} values={[r.content]} />
        </div>
      ))}
    </div>
  );
}
