"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database, HardDrive } from "lucide-react";
import { api } from "../../../../lib/api";
import { healthAction, inTile, toLookAt, type BackupHealth, type DatabaseHealth, type HealthRow, type HealthTile, type VolumeHealth } from "../../../../lib/backup-health";
import { formatSize } from "../../../../lib/backups";
import { engineLabel } from "../../../../lib/databases";
import { relativeTime } from "../../../../lib/fleet";
import { formatDateTime } from "../../../../lib/format-time";
import { scopeByTeam } from "../../../../lib/team-scope";
import type { DbEngine } from "../../../../lib/types";
import { useLoadError } from "../../../../hooks/useLoadError";
import { useTabState } from "../../../../hooks/useTabState";
import { useT } from "../../../../i18n/provider";
import { Tile } from "@/components/choice";
import { BACKUP_HEALTH_PATH, DatabasesTabs } from "../../../../components/backups/databases-tabs";
import { OfflineWhy } from "../../../../components/backups/offline-why";
import { RESTORE_TESTS_PATH, RestoreTestNotice } from "../../../../components/backups/restore-test-notice";
import { ErrorState } from "../../../../components/error-state";
import { PageTitle } from "../../../../components/page-header";
import { SkeletonTable } from "../../../../components/skeleton";
import { StaleNote } from "../../../../components/stale-note";
import { SeverityMark, type Severity } from "../../../../components/status-parts";
import { Tabs } from "../../../../components/tabs-nav";
import { useTeamScope } from "../../../../components/team-scope";
import { Badge, Btn, EmptyState, LinkBtn } from "../../../../components/ui";
import { useCan } from "../../../../hooks/useCan";
import { CheckInput } from "@/components/native-controls";

export default function BackupHealthPage() {
  const t = useT();
  const { teamId } = useTeamScope();
  const health = useQuery({ queryKey: ["backupHealth"], queryFn: () => api.getBackupHealth(), refetchInterval: 30_000 });
  const { data } = health;
  const load = useLoadError(health);
  const [kind, setKind] = useTabState("databases", ["databases", "volumes"]);
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageTitle title={t("backupHealth.title")} subtitle={t("backupHealth.subtitle")} actions={<LinkBtn variant="ghost" href={RESTORE_TESTS_PATH}>{t("restoreTests.title")}</LinkBtn>} />
      <DatabasesTabs active="health" />
      <RestoreTestNotice primary={selected.length === 0} />
      <Tabs
        label={t("backupHealth.title")}
        active={kind}
        onChange={setKind}
        tabs={[{ key: "databases", label: t("backupHealth.databases") }, { key: "volumes", label: t("backupHealth.volumes") }]}
      />
      <StaleNote query={health} />
      {!data ? (
        load.error ? <ErrorState title={t("backupHealth.loadFailed")} error={load.error} onRetry={load.retry} /> : <SkeletonTable rows={5} />
      ) : kind === "volumes" ? (
        <Volumes rows={scopeByTeam(data.volumes, teamId)} />
      ) : (
        <Databases rows={scopeByTeam(data.databases, teamId)} selected={selected} setSelected={setSelected} />
      )}
    </div>
  );
}

function Databases({ rows, selected, setSelected }: { rows: DatabaseHealth[]; selected: string[]; setSelected: (ids: string[]) => void }) {
  const t = useT();
  const canAdd = useCan("databases");
  const [tile, setTile] = useState<HealthTile | null>(null);
  if (!rows.length) return <EmptyState icon={Database} title={t("backupHealth.empty")} action={canAdd && <LinkBtn href="/resources/new?kind=database">{t("databases.newDatabase")}</LinkBtn>} />;
  const look = toLookAt(rows, (r) => r.name);
  const shown = tile ? look.filter((r) => inTile(r, tile)) : look;
  // only what is on screen is acted on
  const chosen = shown.filter((r) => r.canWrite && selected.includes(r.databaseId)).map((r) => r.databaseId);
  const of = (state: HealthRow["state"]) => rows.filter((r) => r.state === state);
  return (
    <>
      <ReadOnly rows={rows} />
      <Tiles rows={rows} tiles={["no_schedule", "overdue", "same_server", "test"]} active={tile} onPick={(k) => { setTile(k); setSelected([]); }} />
      <Problems count={look.length} shown={shown.length} anyHealthy={of("healthy").length > 0} allGood={t("backupHealth.allGood")}>
        {shown.map((r) => (
          <DatabaseRow key={r.databaseId} row={r} checked={selected.includes(r.databaseId)} onCheck={(on) => setSelected(on ? [...selected, r.databaseId] : selected.filter((x) => x !== r.databaseId))} />
        ))}
      </Problems>
      <Group title={t("backupHealth.healthy", { n: of("healthy").length })} rows={of("healthy")}>{(r) => <DatabaseRow key={r.databaseId} row={r} />}</Group>
      <Group title={t("backupHealth.notStarted", { n: of("not_started").length })} note={t("backupHealth.notStartedWhy")} rows={of("not_started")}>{(r) => <PlainRow key={r.databaseId} href={`/databases/${r.databaseId}`} name={r.name} what={engineLabel(r.engine as DbEngine)} />}</Group>
      <Group title={t("backupHealth.notSupported", { n: of("not_supported").length })} note={t("backupHealth.notSupportedWhy")} rows={of("not_supported")}>{(r) => <PlainRow key={r.databaseId} href={`/databases/${r.databaseId}`} name={r.name} what={engineLabel(r.engine as DbEngine)} />}</Group>
      {chosen.length > 0 && (
        <div style={{ position: "sticky", bottom: 16, marginTop: 16, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, padding: "10px 16px", background: "var(--c-sb)", border: "1px solid var(--c-bd)", borderRadius: "var(--r2)" }}>
          <span style={{ flex: "1 1 120px", fontSize: 13, fontWeight: 600 }}>{t("servers.selected", { n: chosen.length })}</span>
          <LinkBtn href={`${BACKUP_HEALTH_PATH}/fix?ids=${chosen.join(",")}`}>{t("backupHealth.fixSelected")}</LinkBtn>
        </div>
      )}
    </>
  );
}

function Volumes({ rows }: { rows: VolumeHealth[] }) {
  const t = useT();
  const [tile, setTile] = useState<HealthTile | null>(null);
  if (!rows.length) return <EmptyState icon={HardDrive} title={t("backupHealth.emptyVolumes")} action={<LinkBtn variant="ghost" href="/apps">{t("nav.apps")}</LinkBtn>} />;
  const name = (r: VolumeHealth) => (r.volume ? `${r.appName} / ${r.volume}` : r.appName);
  const look = toLookAt(rows, name);
  const shown = tile ? look.filter((r) => inTile(r, tile)) : look;
  const of = (state: HealthRow["state"]) => rows.filter((r) => r.state === state);
  const row = (r: VolumeHealth) => {
    const action = healthAction(r);
    const label = action === "schedule" || action === "destination" ? t(`backupHealth.action.${action}`) : t("backupHealth.openVolume");
    return <Row key={`${r.appId}/${r.volume}`} row={r} href={appHref(r)} name={name(r)} action={r.canWrite && r.state !== "healthy" ? <LinkBtn variant="ghost" href={appHref(r)}>{label}</LinkBtn> : undefined} />;
  };
  const plain = (r: VolumeHealth) => <PlainRow key={`${r.appId}/${r.volume}`} href={appHref(r)} name={name(r)} />;
  return (
    <>
      <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--c-tx3)" }}>{t("backupHealth.volumesNoTest")}</p>
      <ReadOnly rows={rows} />
      <Tiles rows={rows} tiles={["no_schedule", "overdue", "same_server"]} active={tile} onPick={setTile} />
      <Problems count={look.length} shown={shown.length} anyHealthy={of("healthy").length > 0} allGood={t("backupHealth.allGoodVolumes")}>{shown.map(row)}</Problems>
      <Group title={t("backupHealth.healthy", { n: of("healthy").length })} rows={of("healthy")}>{row}</Group>
      <Group title={t("backupHealth.excluded", { n: of("excluded").length })} note={t("backupHealth.excludedWhy")} rows={of("excluded")}>{plain}</Group>
      <Group title={t("backupHealth.notStarted", { n: of("not_started").length })} note={t("backupHealth.notStartedVolumeWhy")} rows={of("not_started")}>{plain}</Group>
    </>
  );
}

const appHref = (r: VolumeHealth) => `/apps/${r.appId}?section=storage`;

/** Said once for the page, not on every row. */
function ReadOnly({ rows }: { rows: HealthRow[] }) {
  const t = useT();
  return rows.some((r) => r.canWrite) ? null : <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--c-tx3)" }}>{t("screenStates.readOnly")}</p>;
}

/** The counts filter the list; pressing one again shows everything. */
function Tiles({ rows, tiles, active, onPick }: { rows: HealthRow[]; tiles: HealthTile[]; active: HealthTile | null; onPick: (k: HealthTile | null) => void }) {
  const t = useT();
  return (
    <div role="group" aria-label={t("backupHealth.filter")} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginBottom: 16 }}>
      {tiles.map((k) => {
        const n = rows.filter((r) => inTile(r, k)).length;
        const on = active === k;
        return (
          <Tile
            key={k}
            on={on}
            aria-pressed={on}
            onClick={() => onPick(on ? null : k)}
            className="min-h-16 flex-col items-start justify-center gap-0 px-3.5 py-2.5"
          >
            <span style={{ display: "block", fontSize: 20, fontWeight: 700 }}>{n}</span>
            <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t(`backupHealth.tile.${k}`)}</span>
          </Tile>
        );
      })}
    </div>
  );
}

function Problems({ count, shown, anyHealthy, allGood, children }: { count: number; shown: number; anyHealthy: boolean; allGood: string; children: ReactNode }) {
  const t = useT();
  if (!count) return anyHealthy ? <div style={{ padding: "16px 0" }}><SeverityMark severity="ok" label={allGood} /></div> : null;
  if (!shown) return <EmptyState title={t("common.noResults")} />;
  return <ul className="tg-list-panel tg-phone-cards" aria-label={t("backupHealth.needsLook")}>{children}</ul>;
}

function Group<T>({ title, note, rows, children }: { title: string; note?: string; rows: T[]; children: (r: T) => ReactNode }) {
  if (!rows.length) return null;
  return (
    <details style={{ marginTop: 16, borderTop: "1px solid var(--c-bd)" }}>
      <summary style={{ cursor: "pointer", padding: "12px 0", fontSize: 13, fontWeight: 600 }}>{title}</summary>
      {note && <p style={{ margin: "0 0 8px", fontSize: 12, color: "var(--c-tx3)" }}>{note}</p>}
      <ul className="tg-list-panel" style={{ marginBottom: 12 }}>{rows.map(children)}</ul>
    </details>
  );
}

function PlainRow({ href, name, what }: { href: string; name: string; what?: string }) {
  return (
    <li style={{ listStyle: "none", display: "flex", flexWrap: "wrap", gap: "4px 12px", padding: "10px 0", borderTop: "1px solid var(--c-bd)", fontSize: 13 }}>
      <Link href={href} className="tg-link" style={{ minWidth: 0, overflowWrap: "anywhere" }}>{name}</Link>
      {what && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{what}</span>}
    </li>
  );
}

function DatabaseRow({ row, checked, onCheck }: { row: DatabaseHealth; checked?: boolean; onCheck?: (on: boolean) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["backupHealth"] });
  const backUp = useMutation({ mutationFn: () => api.backupNow(row.databaseId), onSettled: refresh, meta: { successMessage: t("backupHealth.backedUp", { name: row.name }) } });
  const test = useMutation({ mutationFn: () => api.verifyLatestBackup(row.databaseId), onSettled: refresh });
  const href = `/databases/${row.databaseId}?tab=backups`;
  const action = healthAction(row);
  const whyId = `offline-${row.databaseId}`;
  const button =
    action === "backup" || action === "test" ? (
      <>
        <Btn variant="ghost" loading={backUp.isPending || test.isPending} disabled={!row.serverOnline} aria-describedby={row.serverOnline ? undefined : whyId} onClick={() => (action === "backup" ? backUp : test).mutate()}>{t(`backupHealth.action.${action}`)}</Btn>
        {!row.serverOnline && <OfflineWhy id={whyId} server={row.serverName} />}
      </>
    ) : (
      <LinkBtn variant="ghost" href={href}>{t(`backupHealth.action.${action}`)}</LinkBtn>
    );
  return (
    <Row
      row={row}
      href={href}
      name={row.name}
      what={engineLabel(row.engine as DbEngine)}
      check={onCheck && row.canWrite ? <CheckInput checked={!!checked} aria-label={t("backupHealth.select", { name: row.name })} onChange={(e) => onCheck(e.target.checked)} style={{ flexShrink: 0 }} /> : undefined}
      badge={<>{row.stopped && <Badge>{t("common.status.STOPPED")}</Badge>}{!row.testsOn && <Badge>{t("backupHealth.testOff")}</Badge>}</>}
      facts={[
        <span key="t">
          {t("backupHealth.lastTest")}{" "}
          {row.lastTest ? <Link className="tg-link" href={`/databases/${row.databaseId}/restore-tests/${row.lastTest.id}`}>{t(`restoreTests.resultWord.${row.lastTest.result}`)}, {relativeTime(row.lastTest.at, t)}</Link> : t("backupHealth.never")}
        </span>,
      ]}
      action={row.canWrite && row.state !== "healthy" ? button : undefined}
    />
  );
}

/** The worst problem first and in words, then the rest, then the facts behind them. */
function Row({ row, href, name, what, check, badge, facts = [], action }: { row: HealthRow; href: string; name: string; what?: string; check?: ReactNode; badge?: ReactNode; facts?: ReactNode[]; action?: ReactNode }) {
  const t = useT();
  const [worst, ...rest] = row.problems;
  const severity: Severity = row.state === "healthy" ? "ok" : row.state === "unknown" ? "unknown" : worst === "test_failed" ? "danger" : "warn";
  const place = row.place === "removed" || row.place === "local" || row.place === "other_server" ? t(`backupHealth.place.${row.place}`) : row.place === "same_server" ? t("backupHealth.place.same_server", { name: row.destination ?? t("backupHealth.place.remote") }) : (row.destination ?? t("backupHealth.place.remote"));
  const all = [
    row.serverName,
    row.lastBackupAt ? `${t("backupHealth.lastBackup")} ${relativeTime(row.lastBackupAt, t)}${row.lastBackupBytes ? ` (${formatSize(row.lastBackupBytes)})` : ""}` : t("backupHealth.noBackup"),
    row.place && `${place}, ${row.encrypted === null ? t("backupHealth.encryptionUnknown") : row.encrypted ? t("backupHealth.encrypted") : t("backupHealth.notEncrypted")}`,
    ...facts,
    row.nextBackupAt && t("backupHealth.next", { when: formatDateTime(row.nextBackupAt) }),
  ].filter(Boolean);
  return (
    <li style={{ listStyle: "none", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 12px", padding: "14px 0", borderTop: "1px solid var(--c-bd)" }}>
      {check}
      <div style={{ flex: "1 1 220px", minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 10px" }}>
          <SeverityMark severity={severity} label={worst ? t(`backupHealth.problem.${worst}`) : row.state === "unknown" ? t("backupHealth.statusUnknown") : t("backupHealth.ok")} />
          <Link href={href} className="tg-link" style={{ fontSize: 13, fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" }}>{name}</Link>
          {what && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{what}</span>}
          {!row.serverOnline && <Badge>{t("screenStates.serverOffline")}</Badge>}
          {badge}
        </div>
        {(rest.length > 0 || row.unknown) && (
          <span style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>
            {[...rest.map((p) => t(`backupHealth.problem.${p}`)), ...(row.unknown ? [t(`backupHealth.unknown.${row.unknown}`)] : [])].join(". ")}
          </span>
        )}
        {row.alertWait && (
          <span style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>
            {t(`backupHealth.alertWait.${row.alertWait}`)} <Link href="/notifications" className="tg-link">{t("backupHealth.alertWait.channels")}</Link>
          </span>
        )}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 14px", fontSize: 12, color: "var(--c-tx3)" }}>{all.map((f, i) => <span key={i} style={{ minWidth: 0, overflowWrap: "anywhere" }}>{f}</span>)}</div>
      </div>
      {action && <div className="tg-row-action" style={{ flexShrink: 0, maxWidth: "100%" }}>{action}</div>}
    </li>
  );
}
