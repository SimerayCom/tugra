"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CleanupRemnant, CleanupResultCode, CompletenessRow } from "@tugra/shared";
import { api, ApiError } from "../lib/api";
import { useT } from "../i18n/provider";
import { cleanupGuard } from "../lib/launch-guards";
import { MOVE_OFF_HREF, connectHref, readFirstHref } from "../lib/coolify-move";
import Link from "next/link";
import { canOfferConfirm, cleanupCardShown, cleanupErrorKey, cleanupNeedsRead, cleanupFailureKey, rowNeedsAttention, sizeText, splitRemnants } from "../lib/coolify-cleanup";
import { Badge, Btn, SectionCard } from "./ui";
import { useConfirm } from "./confirm";
import { useToast } from "./toast";
import { CoolifyRetireSection } from "./coolify-retire-section";
import { CoolifyLeftoversSection } from "./coolify-leftovers-section";
import { scanQueryKey } from "./server-scan-card";
import { scanSteps } from "../lib/scan-steps";
import { OpProgress } from "./progress-view";

const STATUS_TONE = { CHECKING: "muted", INCOMPLETE: "warn", READY: "ok", CLEANING: "lapis", CLEANED: "ok", FAILED: "danger" } as const;
const RESULT_TONE = { ok: "ok", absent: "muted", in_use: "warn", running: "warn", mounted: "warn", changed: "warn", refused: "muted", failed: "danger" } as const satisfies Record<CleanupResultCode, string>;

const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "8px 0", display: "flex", gap: "4px 10px", flexWrap: "wrap", alignItems: "center", minWidth: 0, fontSize: 13 };
const mono: React.CSSProperties = { fontSize: 12, overflowWrap: "anywhere", minWidth: 0 };
const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)" };

function ChecklistRow({ row, onWaive, busy }: { row: CompletenessRow; onWaive?: (items: string[]) => void; busy?: boolean }) {
  const t = useT();
  const bad = rowNeedsAttention(row);
  return (
    <li style={li} data-testid={`cleanup-row-${row.kind}`}>
      <span style={{ fontWeight: 600, flex: "1 1 140px" }}>{t(`coolifyCleanup.kind.${row.kind}`)}</span>
      <Badge tone={bad ? "warn" : "ok"}>{t("coolifyCleanup.counts", { tugra: row.tugra, coolify: row.coolify })}</Badge>
      {row.unreadable && <span style={{ ...dim, flexBasis: "100%" }}>{t("coolifyCleanup.unreadable")}</span>}
      {row.missing.length > 0 && <span style={{ ...dim, flexBasis: "100%", overflowWrap: "anywhere" }}>{t("coolifyCleanup.missing", { list: row.missing.join(", ") })}</span>}
      {row.notCarried && row.notCarried.length > 0 && <span style={{ ...dim, flexBasis: "100%" }}>{t("coolifyCleanup.notCarried", { list: row.notCarried.join(", ") })}</span>}
      {row.waived && row.waived.length > 0 && <span style={{ ...dim, flexBasis: "100%" }}>{t("coolifyCleanup.waived", { list: row.waived.join(", ") })}</span>}
      {row.socketKept && row.socketKept.length > 0 && <span style={{ ...dim, flexBasis: "100%" }}>{t("coolifyCleanup.socketKept", { list: row.socketKept.join(", ") })}</span>}
      {row.goneFromHost && row.goneFromHost.length > 0 && <span style={{ ...dim, flexBasis: "100%" }}>{t("coolifyCleanup.goneFromHost", { list: row.goneFromHost.join(", ") })}</span>}
      {/* a notification channel Tugra does not have may be left out on purpose (another channel is used); data never can */}
      {row.kind === "notification" && row.missing.length > 0 && onWaive && (
        <Btn variant="ghost" disabled={busy} onClick={() => onWaive(row.missing.map((m) => `notification:${m}`))} style={{ minHeight: 44 }}>
          {t("coolifyCleanup.waive")}
        </Btn>
      )}
    </li>
  );
}

function RemnantRow({ r }: { r: CleanupRemnant }) {
  const t = useT();
  return (
    <li style={li}>
      <Badge tone="muted">{t(`coolifyCleanup.remnant.${r.kind}`)}</Badge>
      <span className="mono" style={mono}>{r.name}</span>
      {r.sizeBytes !== null && <span style={dim}>{sizeText(r.sizeBytes)}</span>}
      {r.keep && r.reason && <Badge tone="warn">{t(`coolifyCleanup.keep.${r.reason}`)}</Badge>}
    </li>
  );
}

/**
 * "Clean up Coolify" for one server (owner only; the hub enforces it). Checking changes nothing. Removal is offered only for a complete checklist,
 * and only after the owner types the server's name; the request quotes the fingerprint of the list shown, so a changed list is refused.
 */
const GUARD_KEY = { control_plane: "coolifyCleanup.error.control_plane", no_coolify_link: "coolifyCleanup.error.no_coolify_link", read_stale: "coolifyCleanup.error.read_stale", takeover_not_verified: "coolifyCleanup.error.takeover_not_verified" } as const;

export function CoolifyCleanupCard({ serverId, serverName, online, teamId }: { serverId: string; serverName: string; online: boolean; teamId?: string }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const key = ["coolify-cleanup", serverId];
  // the move-off status the page already loads says, before the click, what the hub would refuse: the Coolify host, an unknown server, an old read
  const move = useQuery({ queryKey: ["coolify-move", teamId], queryFn: () => api.coolifyMoveStatus(teamId as string), enabled: !!teamId, staleTime: 15_000, retry: false });
  const guard = cleanupGuard(move.data?.servers.find((x) => x.serverId === serverId), move.data?.hub, Date.now());
  const latest = useQuery({
    queryKey: key,
    queryFn: () => api.coolifyCleanupLatest(serverId),
    refetchInterval: (q) => (q.state.data?.status === "CLEANING" ? 2000 : false),
  });
  // a re-check keeps what the owner left out on purpose before, and adds what they leave out now
  const check = useMutation({
    mutationFn: (more: string[] = []) => {
      const before = (v?.completeness ?? []).flatMap((r) => (r.waived ?? []).map((w) => `${r.kind}:${w}`));
      return api.coolifyCleanupCheck(serverId, [...new Set([...before, ...more])]);
    },
    onSuccess: (nv) => qc.setQueryData(key, nv),
  });
  const remove = useMutation({
    mutationFn: (body: { id: string; listHash: string }) => api.coolifyCleanupConfirm(body.id, { confirm: serverName, listHash: body.listHash }),
    onSuccess: (v) => { qc.setQueryData(key, v); if (v.status === "CLEANED") toast(t("coolifyCleanup.confirm.done", { server: serverName }), "success"); },
    onError: () => qc.invalidateQueries({ queryKey: key }),
  });
  const v = latest.data ?? null;
  const { removable, kept } = splitRemnants(v?.remnants ?? []);
  const err = check.error ?? remove.error;
  // A check that stopped only because no Coolify read knows this server is not a failure: say "read the Coolify first", calmly.
  const needsRead = v?.status === "FAILED" && cleanupNeedsRead(v.failureCode);
  const errNeedsRead = err instanceof ApiError && cleanupNeedsRead(err.code) ? err.code : null;
  const busy = check.isPending || remove.isPending || v?.status === "CHECKING" || v?.status === "CLEANING";
  // the scan the server page already loads (same cache): Coolify's containers there are a trace even before any Coolify read
  const scan = useQuery({ queryKey: scanQueryKey(serverId), queryFn: () => api.getServerScan(serverId), enabled: !!teamId, retry: false });
  const scanCoolify = (() => {
    const report = scan.data?.report;
    if (!report) return 0;
    const st = scanSteps(report);
    return st.platformApps.coolify + st.platformInfra.coolify;
  })();
  const shown = cleanupCardShown({
    teamKnown: !!teamId,
    pending: latest.isPending || move.isPending || (scan.isPending && !move.data?.servers.some((x) => x.serverId === serverId && (x.coolify || x.isCoolifyHub))),
    record: !!v,
    moveFailed: move.isError,
    row: move.data?.servers.find((x) => x.serverId === serverId),
    scanCoolify,
  });

  const onRemove = async () => {
    if (!canOfferConfirm(v)) return;
    const ok = await confirm({
      title: t("coolifyCleanup.confirm.title"),
      body: t("coolifyCleanup.confirmBody", { n: removable.length, server: serverName }),
      confirmLabel: t("coolifyCleanup.confirmLabel", { server: serverName }),
      confirmText: serverName,
      danger: true,
    });
    if (ok) remove.mutate({ id: v.id, listHash: v.listHash });
  };

  if (!shown) return null;
  // once the server is cleaned, what was checked and removed is history: folded away. What is still on the server stays in view
  const cleaned = v?.status === "CLEANED";
  const checklist = (
    <>
      {v && v.completeness.length > 0 && (
        <>
          <h4 style={{ margin: "16px 0 4px", fontSize: 13 }}>{t("coolifyCleanup.checklistTitle")}</h4>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>{v.completeness.map((r) => <ChecklistRow key={r.kind} row={r} busy={busy} onWaive={online ? (items) => check.mutate(items) : undefined} />)}</ul>
          <p style={{ ...dim, margin: "8px 0 0", color: v.complete ? "var(--c-g)" : "var(--c-am)" }}>{v.complete ? t("coolifyCleanup.complete") : t("coolifyCleanup.incompleteNote")}</p>
        </>
      )}
    </>
  );
  const keptList = kept.length > 0 && (
    <>
      <div style={{ ...dim, marginTop: 10 }}>{t("coolifyCleanup.keptTitle")}</div>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>{kept.map((r) => <RemnantRow key={`${r.kind}:${r.name}`} r={r} />)}</ul>
    </>
  );
  const lists = (
    <>
      {v && v.status !== "CHECKING" && v.completeness.length > 0 && (
        <>
          <h4 style={{ margin: "16px 0 4px", fontSize: 13 }}>{t("coolifyCleanup.listTitle")}</h4>
          {v.remnants.length === 0 && <p style={dim}>{t("coolifyCleanup.listNone")}</p>}
          {removable.length > 0 && (
            <>
              <div style={{ ...dim, marginTop: 6 }}>{t("coolifyCleanup.removeTitle")}</div>
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>{removable.map((r) => <RemnantRow key={`${r.kind}:${r.name}`} r={r} />)}</ul>
            </>
          )}
          {!cleaned && keptList}
        </>
      )}

      {v && v.results.length > 0 && (
        <ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>
          {v.results.map((r) => (
            <li key={`${r.kind}:${r.name}`} style={li}>
              <Badge tone={RESULT_TONE[r.code]}>{t(`coolifyCleanup.result.${r.code}`)}</Badge>
              <span className="mono" style={mono}>{r.name}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
  return (
    <SectionCard title={t("coolifyCleanup.title")} desc={cleaned ? undefined : t("coolifyCleanup.subtitle")} right={v ? needsRead ? <Badge tone="muted">{t("coolifyCleanup.needsRead")}</Badge> : <Badge tone={STATUS_TONE[v.status]}>{t(`coolifyCleanup.status.${v.status}`)}</Badge> : undefined}>
      <p style={{ ...dim, margin: "0 0 10px" }}>{t("coolifyCleanup.intro")}</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn variant={v ? "ghost" : "primary"} disabled={!online || busy || !!guard} loading={check.isPending} onClick={() => check.mutate([])} style={{ minHeight: 44 }}>
          {check.isPending ? t("coolifyCleanup.checking") : v ? t("coolifyCleanup.recheck") : t("coolifyCleanup.check")}
        </Btn>
        {canOfferConfirm(v) && (
          <Btn variant="danger" disabled={busy} loading={remove.isPending} onClick={onRemove} style={{ minHeight: 44 }}>
            {remove.isPending ? t("coolifyCleanup.confirm.removing") : t("coolifyCleanup.confirm.button")}
          </Btn>
        )}
      </div>
      {/* the hub writes the results when it is through, not one by one: a moving bar. The date is that of the first removal, so a later one shows no time */}
      {v?.status === "CLEANING" && <OpProgress title={t("coolifyCleanup.confirm.removing")} since={v.cleanedAt ? null : v.confirmedAt} />}
      {guard && (
        <p role="note" data-testid="cleanup-guard" style={{ color: "var(--c-am)", fontSize: 12.5, margin: "10px 0 0", lineHeight: 1.5 }}>
          {t(GUARD_KEY[guard])}
          {guard !== "control_plane" && (
            <>
              {" "}
              <Link href={guard === "read_stale" && move.data?.hub ? connectHref(move.data.hub.serverId) : MOVE_OFF_HREF} className="tg-link">{t(guard === "read_stale" ? "coolifyCleanup.guard.readAgain" : "coolifyCleanup.guard.openMoveOff")}</Link>
            </>
          )}
        </p>
      )}
      {err && !errNeedsRead && <p role="alert" style={{ color: "var(--c-r)", fontSize: 12.5, margin: "10px 0 0" }}>{t(cleanupErrorKey(err))}</p>}
      {errNeedsRead && !needsRead && (
        <p role="note" data-testid="cleanup-needs-read" style={{ color: "var(--c-tx2)", fontSize: 12.5, margin: "10px 0 0", display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span>{t(cleanupErrorKey(err))}</span>
          <Link href={readFirstHref(move.data?.hub?.serverId)} className="tg-link" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }}>{t("coolifyCleanup.needsReadLink")}</Link>
        </p>
      )}
      {v?.failureCode && needsRead && (
        <p role="note" data-testid="cleanup-needs-read" style={{ color: "var(--c-tx2)", fontSize: 12.5, margin: "10px 0 0", display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span>{t(cleanupFailureKey(v.failureCode) ?? "coolifyCleanup.failure.conflict")}</span>
          <Link href={readFirstHref(move.data?.hub?.serverId)} className="tg-link" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }}>{t("coolifyCleanup.needsReadLink")}</Link>
        </p>
      )}
      {v?.failureCode && !needsRead && <p role="alert" style={{ color: "var(--c-r)", fontSize: 12.5, margin: "10px 0 0" }}>{t(cleanupFailureKey(v.failureCode) ?? "coolifyCleanup.failure.conflict")}</p>}

      {!cleaned && checklist}
      {v && (v.complete || v.status === "CLEANED") && <CoolifyRetireSection serverId={serverId} serverName={serverName} online={online} />}
      {cleaned ? keptList : lists}
      {v && (cleaned || (v.status === "READY" && v.complete && v.remnants.every((r) => r.keep))) && <CoolifyLeftoversSection view={v} serverName={serverName} online={online} teamId={teamId} />}
      {cleaned && (
        <details data-testid="cleanup-details" style={{ marginTop: 12 }}>
          <summary style={{ cursor: "pointer", fontSize: 12.5, minHeight: 44, display: "flex", alignItems: "center" }}>{t("coolifyCleanup.details")}</summary>
          {checklist}
          {lists}
        </details>
      )}
    </SectionCard>
  );
}
