"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldAlert, ShieldCheck, ShieldQuestion } from "lucide-react";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { relativeTime } from "../lib/fleet";
import { SEVERITIES, advisoryUrl, countsOf, distroName, isMalware, totalOf, type AppImageScan, type ImageFinding, type ImageScanRow, type LibraryFinding, type LibraryUpdate, type Severity, type SeverityCounts } from "../lib/image-scan";
import { useToast } from "./toast";
import { ProgressView } from "./progress-view";
import { Btn, SectionCard } from "./ui";
import { formatFixed } from "../lib/format";

const COLOR: Record<Severity, string> = { critical: "var(--c-r)", high: "var(--c-am)", medium: "var(--c-tx2)", low: "var(--c-tx3)", unknown: "var(--c-tx3)" };

/** The levels that are not zero, each with its number and name (never a colour alone). */
export function SeverityBadges({ counts, only }: { counts: SeverityCounts; only?: readonly Severity[] }) {
  const t = useT();
  return (
    <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
      {(only ?? SEVERITIES).filter((s) => counts[s] > 0).map((s) => (
        <span key={s} data-severity={s} style={{ fontSize: 12, fontWeight: 700, padding: "1px 7px", borderRadius: "var(--r1)", border: `1px solid ${COLOR[s]}`, color: COLOR[s], whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
          {t("imageScan.countLabel", { n: counts[s], level: t(`imageScan.${s}`) })}
        </span>
      ))}
    </span>
  );
}

const note = { fontSize: 12, color: "var(--c-tx3)", margin: "6px 0 0" } as const;
const cell = { padding: "6px 10px 6px 0", textAlign: "left", verticalAlign: "top", overflowWrap: "anywhere" } as const;

const UPDATES = 5;

/** The dates of the lists an image was compared with, the oldest first. */
const listDates = (row: ImageScanRow): string[] => [row.matchedAt, row.libraries.matchedAt].filter((d): d is string => !!d).sort();

/** What to do about it: which library to move to which version, and what a newer base image takes care of. */
function Updates({ row, onRebuild }: { row: ImageScanRow; onRebuild?: () => void }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const own = row.libraries.updates.filter((u) => !u.tool);
  const tools = row.libraries.updates.length - own.length;
  const system = row.status === "ok" ? row.fixable : 0;
  // what has no fix in this release may have one in the next
  const move = !row.supportEnded && row.newerRelease && row.status === "ok" && row.critical + row.high > 0 && row.fixable < totalOf(row);
  if (!own.length && !tools && !system && !move) return null;
  const line = (u: LibraryUpdate) => (
    <li key={`${u.kind} ${u.pkg} ${u.from}`} style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", padding: "5px 0" }}>
      <span style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{u.pkg}</span>
      <span className="mono" style={{ overflowWrap: "anywhere" }}>{t("imageScan.updateStep", { from: u.from, to: u.to })}</span>
      <span style={{ color: "var(--c-tx3)" }}>
        {t(u.fixes === 1 ? "imageScan.updateFixesOne" : "imageScan.updateFixes", { n: u.fixes })}
        {u.major && ` · ${t("imageScan.updateMajor")}`}
      </span>
    </li>
  );
  return (
    <div data-testid="image-scan-updates" style={{ marginTop: 10, fontSize: 12 }}>
      <div style={{ fontWeight: 600 }}>{t("imageScan.updatesTitle")}</div>
      <ul style={{ listStyle: "none", margin: "4px 0 0", padding: 0 }}>
        {(all ? own : own.slice(0, UPDATES)).map(line)}
        {system > 0 && <li style={{ padding: "5px 0" }}>{t(system === 1 ? "imageScan.updateSystemOne" : "imageScan.updateSystem", { n: system })}</li>}
        {tools > 0 && <li style={{ padding: "5px 0" }}>{t(tools === 1 ? "imageScan.updateToolsOne" : "imageScan.updateTools", { n: tools })}</li>}
        {move && <li style={{ padding: "5px 0" }}>{t("imageScan.updateRelease", { distro: distroName(row.distro), release: row.newerRelease! })}</li>}
      </ul>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
        {own.length > UPDATES && !all && <Btn variant="ghost" onClick={() => setAll(true)}>{t("imageScan.updatesAll", { n: own.length })}</Btn>}
        {onRebuild && system + tools > 0 && <Btn variant="ghost" onClick={onRebuild}>{t("imageScan.rebuild")}</Btn>}
      </div>
    </div>
  );
}

function ImageRow({ row, named, onRebuild }: { row: ImageScanRow; named: boolean; onRebuild?: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const libs = row.libraries;
  const counts = countsOf(row);
  const total = totalOf(counts);
  // an image without system packages is judged by its libraries alone, and one of an uncovered system still shows what they have
  const judged = (row.status === "ok" || (row.status === "empty" && libs.status === "ok")) && (libs.status === "ok" || libs.status === "empty");
  const clean = judged && total === 0 && !row.listStale;
  const known = clean || total > 0;
  const findings: Array<ImageFinding & Partial<LibraryFinding>> = [...row.findings, ...libs.findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || Number(a.fixed === null) - Number(b.fixed === null));
  const headline = row.status === "ok" || row.status === "empty" ? (libs.status === "too_many" ? "failed" : libs.status === "failed" || libs.status === "pending" ? libs.status : row.status) : row.status;
  const Icon = !known ? ShieldQuestion : total === 0 ? ShieldCheck : ShieldAlert;
  const tone = !known ? "var(--c-tx3)" : total === 0 ? "var(--c-g)" : counts.critical > 0 ? "var(--c-r)" : counts.high > 0 ? "var(--c-am)" : "var(--c-tx2)";
  return (
    <div data-testid="image-scan-row" style={{ padding: "10px 0", borderTop: named ? "1px solid var(--c-bd)" : undefined }}>
      {named && <div className="mono" style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 6, overflowWrap: "anywhere" }}>{row.container}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Icon size={18} color={tone} aria-hidden style={{ flexShrink: 0 }} />
        {total > 0 ? <SeverityBadges counts={counts} /> : <span style={{ fontWeight: 600, fontSize: 14, color: tone }}>{t(clean ? "imageScan.clean" : judged ? "imageScan.stale" : `imageScan.${headline}`)}</span>}
        {row.distro && <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--c-tx3)" }}>{distroName(row.distro)} {row.release}</span>}
      </div>
      {clean && <p style={note}>{t("imageScan.cleanNote", { n: row.packageCount + libs.count })}</p>}
      {row.listStale && <p role="note" style={{ ...note, color: "var(--c-am)" }}>{t("imageScan.staleNote", { when: relativeTime(listDates(row)[0]!) })}</p>}
      {total > 0 && <p style={note}>{counts.fixable > 0 ? t("imageScan.fixable", { n: counts.fixable, total }) : t("imageScan.noneFixable")}</p>}
      {row.status === "uncovered" && <p style={note}>{t("imageScan.uncoveredNote", { distro: row.distro ? `${distroName(row.distro)} ${row.release}`.trim() : t("imageScan.uncoveredOther") })}</p>}
      {(row.status === "pending" || row.status === "failed" || (row.status === "empty" && libs.status === "empty")) && <p style={note}>{t(`imageScan.${row.status}Note`)}</p>}
      {row.status !== "pending" && row.status !== "failed" && (libs.status === "pending" || libs.status === "failed" || libs.status === "too_many") && <p style={note}>{t(`imageScan.libraries_${libs.status}`)}</p>}
      {row.supportEnded && (
        <p role="note" style={{ ...note, color: "var(--c-am)" }}>{t("imageScan.supportEnded", { distro: distroName(row.distro), release: row.release, date: row.supportEnded })}{row.newerRelease && ` ${t("imageScan.supportNext", { distro: distroName(row.distro), release: row.newerRelease })}`}</p>
      )}
      <Updates row={row} onRebuild={onRebuild} />
      {total > 0 && (
        <div style={{ marginTop: 8 }}>
          <Btn variant="ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls={listId}>{open ? t("imageScan.hide") : t("imageScan.showAll", { n: total })}</Btn>
          <div id={listId} hidden={!open}>
            {open && (
              <>
                {findings.length < total && <p style={note}>{t("imageScan.shownOf", { n: findings.length, total })}</p>}
                <div style={{ overflowX: "auto", maxHeight: 420, overflowY: "auto", marginTop: 8 }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                    <thead>
                      <tr style={{ color: "var(--c-tx3)" }}>
                        {(["colIssue", "colPackage", "colInstalled", "colFixed"] as const).map((k) => <th key={k} scope="col" style={{ ...cell, fontWeight: 600 }}>{t(`imageScan.${k}`)}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {findings.map((f) => {
                        const url = advisoryUrl(f.id);
                        return (
                          <tr key={`${f.kind ?? "os"} ${f.id} ${f.pkg} ${f.version}`} style={{ borderTop: "1px solid var(--c-bd)" }}>
                            <td style={{ ...cell, minWidth: 130 }}>
                              {url ? <a href={url} target="_blank" rel="noopener noreferrer">{f.id}</a> : f.id}
                              <div style={{ color: COLOR[f.severity] }}>
                                {t(`imageScan.${f.severity}`)}
                                {f.score !== null && ` ${formatFixed(f.score, 1)}`}
                                {f.estimated && ` (${t("imageScan.estimated")})`}
                              </div>
                            </td>
                            <td style={cell}>
                              {f.pkg}
                              {f.kind && <div style={{ color: "var(--c-tx3)" }}>{t(`imageScan.kind_${f.kind}`)} <span className="mono">{f.root}</span></div>}
                            </td>
                            <td className="mono" style={cell}>{f.version}</td>
                            <td className="mono" style={cell}>{isMalware(f.id) ? <span style={{ color: "var(--c-r)" }}>{t("imageScan.harmful")}</span> : (f.fixed ?? <span style={{ color: "var(--c-tx3)" }}>{t("imageScan.noFix")}</span>)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** On an app's overview: what is known about the packages of the images it runs. Nothing while the owner's switch is off. `onRebuild`: deploy again
 *  with fresh images, for who may. */
export function AppImageScanCard({ id, onRebuild }: { id: string; onRebuild?: () => void }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["image-scan", id],
    queryFn: () => api.getAppImageScan(id),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    // the advisories of a release seen for the first time arrive some minutes later
    refetchInterval: (query) => ((query.state.data as AppImageScan | undefined)?.images.some((i) => i.status === "pending" || i.libraries.status === "pending") ? 15_000 : false),
  });
  const scan = useMutation({
    mutationFn: () => api.scanAppImages(id),
    onSuccess: (r) => qc.setQueryData(["image-scan", id], r),
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("imageScan.scanFailed"), "error"),
  });
  const data = q.data;
  if (!data?.enabled) return null;
  const waiting = data.images.filter((i) => i.status === "pending" || i.libraries.status === "pending").length;
  const oldest = data.images.map((i) => i.readAt).sort()[0];
  const list = data.images.flatMap(listDates).sort()[0];
  return (
    <SectionCard title={t("imageScan.title")} desc={t("imageScan.desc")}>
      {(scan.isPending || waiting > 0) && (
        <ProgressView
          summaryOnly
          title={scan.isPending ? t("progressRun.scanRunning") : undefined}
          indeterminate={scan.isPending || data.images.length < 2}
          data={{ items: [], total: data.images.length, done: data.images.length - waiting, failed: 0, startedAt: scan.isPending ? new Date(scan.submittedAt).toISOString() : undefined }}
        />
      )}
      {data.images.length === 0 && <p style={{ ...note, margin: 0 }}>{t("imageScan.notYet")}</p>}
      {data.images.map((row) => <ImageRow key={row.container} row={row} named={data.images.length > 1} onRebuild={onRebuild} />)}
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
        {data.canScan && <Btn variant="ghost" loading={scan.isPending} onClick={() => scan.mutate()}>{t("imageScan.scanNow")}</Btn>}
        {oldest && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("imageScan.readAt", { when: relativeTime(oldest) })}</span>}
        {list && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("imageScan.listAt", { when: relativeTime(list) })}</span>}
      </div>
      <p style={note}>{t("imageScan.languages")}</p>
    </SectionCard>
  );
}

const FLEET_ROWS = 5;

/** On the Fleet page: the apps whose images have critical or high issues, the worst first. */
export function ImageScanFleetCard({ teamId }: { teamId: string | null }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const { data } = useQuery({ queryKey: ["image-scan", "summary", teamId], queryFn: () => api.getImageScanSummary(teamId), staleTime: 60_000, refetchOnWindowFocus: false });
  if (!data?.enabled || data.apps.length === 0) return null;
  const serious = data.apps.filter((a) => a.critical > 0 || a.high > 0 || a.supportEnded);
  const unchecked = data.apps.filter((a) => a.listStale || (a.status !== "ok" && a.status !== "empty")).length;
  const shown = all ? serious : serious.slice(0, FLEET_ROWS);
  return (
    <SectionCard title={t("imageScan.fleetTitle")}>
      {serious.length === 0 && <p style={{ ...note, margin: 0 }}>{t("imageScan.fleetNone")}</p>}
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {shown.map((a) => (
          <li key={a.appId} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "7px 0", borderTop: "1px solid var(--c-bd)" }}>
            <Link href={`/apps/${a.appId}`} style={{ fontWeight: 600, fontSize: 13, minWidth: 0, overflowWrap: "anywhere" }}>{a.name}</Link>
            <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {a.supportEnded && <span style={{ fontSize: 12, color: "var(--c-am)" }}>{t("imageScan.fleetEnded")}</span>}
              <SeverityBadges counts={a} only={["critical", "high"]} />
            </span>
          </li>
        ))}
      </ul>
      {serious.length > FLEET_ROWS && !all && <div style={{ marginTop: 8 }}><Btn variant="ghost" onClick={() => setAll(true)}>{t("imageScan.fleetMore", { n: serious.length })}</Btn></div>}
      {unchecked > 0 && <p style={note}>{t("imageScan.fleetUnchecked", { n: unchecked })}</p>}
    </SectionCard>
  );
}
