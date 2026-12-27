"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TakeoverCertState, TakeoverItemView, TakeoverView } from "@tugra/shared";
import { api, ApiError } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { actionsFor, confirmMatches, dbRollup, isReversed, pollMs, exclusiveApps, rebuildCandidates, rebuildOf, rollup, serviceRollup, toggleChoice, verifyHasWork, type TakeoverAction } from "../../lib/inplace";
import { Badge, Btn, SectionCard, Spinner, Working } from "../ui";
import { Modal } from "../modal";
import { TypedConfirmField } from "../typed-confirm-field";
import { useToast } from "../toast";
import { CoolifySide } from "./coolify-side";
import { EnvIntegrityPanel } from "./env-integrity";
import { takeoverErrorText } from "./takeover-error";
import { exactImageText } from "./exact-image-text";
import { OpProgress } from "../progress-view";
import { CheckInput } from "@/components/native-controls";

type T = ReturnType<typeof useT>;

export { takeoverErrorText } from "./takeover-error";

const CERT_TONE: Record<TakeoverCertState, "muted" | "warn" | "ok" | "danger"> = { pending: "muted", fallback: "warn", issued: "ok", failed: "danger", kept: "ok" };
const CHECK_TONE = { pending: "muted", ok: "ok", failed: "danger" } as const;

/**
 * Take a server over in place: plan, test (Tugra's proxy with no published port), take the ports, get new certificates, give back to Coolify.
 * Names, counts and codes only. The two steps that change the box's ports ask for the server's name to be typed. Mobile first: one column,
 * wrapping rows, 44px targets.
 */
export function TakeoverPanel({ serverId, serverName, opId }: { serverId: string; serverName: string; opId?: string }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const [typed, setTyped] = useState<null | { kind: "swap" | "giveBack" }>(null);
  const [name, setName] = useState("");
  const q = useQuery({
    queryKey: ["coolify-inplace", serverId],
    queryFn: () => api.listInPlace(serverId),
    refetchInterval: (query) => pollMs(current(query.state.data ?? [])),
  });
  const view = current(q.data ?? []);
  const doing = view?.phase ?? (view?.status === "SWAPPING" ? { code: "switching" as const, name: undefined, count: undefined } : view?.status === "GIVING_BACK" ? { code: "giving-back" as const, name: undefined, count: undefined } : null);
  // The owner's choice of apps to rebuild with Tugra; until something is chosen, what a planned takeover already says
  const [chosen, setChosen] = useState<string[] | null>(null);
  // Apps that share writable data with Coolify's copy cannot be rebuilt beside it: said at the choice (from an earlier plan, or a refusal already seen here), never ticked
  const [refused, setRefused] = useState<string[]>([]);
  const exclusive = exclusiveApps(view, refused);
  const selected = (chosen ?? rebuildOf(view?.status === "PLANNED" ? view : null)).filter((x) => !exclusive.has(x));
  // Only before anything is changed on the box: a plan changes nothing, so it can be redone with another choice
  const picking = q.isSuccess && (!view || isReversed(view) || (view.status === "PLANNED" && !view.runId));
  const op = useQuery({ queryKey: ["import-op-takeover", opId], queryFn: () => api.getImportOperation(opId ?? ""), enabled: picking && !!opId, staleTime: 60_000 });
  const candidates = rebuildCandidates(op.data);
  const done = (v: TakeoverView) => {
    qc.setQueryData<TakeoverView[]>(["coolify-inplace", serverId], (old) => [v, ...(old ?? []).filter((x) => x.id !== v.id)]);
    setTyped(null);
    setName("");
  };
  const fail = (e: unknown) => toast(takeoverErrorText(t, e), "error");
  const plan = useMutation({
    mutationFn: () => api.planInPlace({ serverId, opId: opId ?? "", ...(selected.length > 0 ? { rebuild: selected } : {}) }),
    onSuccess: (v: TakeoverView) => {
      done(v);
      setChosen(null);
    },
    onError: (e) => {
      const ref = e instanceof ApiError && e.code === "takeover_rebuild_needs_side_by_side" ? e.data?.itemRef : null;
      if (typeof ref === "string") setRefused((r) => (r.includes(ref) ? r : [...r, ref]));
      fail(e);
    },
  });
  const test = useMutation({ mutationFn: () => api.testInPlace(view!.id), onSuccess: done, onError: fail });
  const verify = useMutation({ mutationFn: () => api.verifyInPlace(view!.id), onSuccess: done, onError: fail });
  const swap = useMutation({ mutationFn: () => api.swapInPlace(view!.id, name.trim()), onSuccess: done, onError: fail });
  const giveBack = useMutation({ mutationFn: () => api.giveBackInPlace(view!.id, name.trim()), onSuccess: done, onError: fail });
  const busy = plan.isPending || test.isPending || verify.isPending || swap.isPending || giveBack.isPending;
  // Planning needs the guided run it belongs to: without one this screen only shows and continues a takeover that exists.
  const actions = actionsFor(view).filter((a) => a !== "plan" || !!opId);
  const r = view ? rollup(view) : null;
  const dbr = view ? dbRollup(view) : null;
  const svr = view ? serviceRollup(view) : null;

  const press = (a: TakeoverAction) => {
    if (a === "plan") plan.mutate();
    else if (a === "test") test.mutate();
    else if (a === "verify") verify.mutate();
    else setTyped({ kind: a });
  };
  const label = (a: TakeoverAction): string => t(`coolifyInPlace.action.${a}`);

  return (
    <>
    <SectionCard title={t("coolifyInPlace.title")} desc={t("coolifyInPlace.subtitle")} style={{ padding: 20, marginBottom: 0 }}>
      {q.isLoading && <Spinner />}
      {q.isError && <p role="alert" style={{ color: "var(--c-r)", fontSize: 13 }}>{t("coolifyInPlace.error.generic")}</p>}
      {!q.isLoading && !view && <p style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("coolifyInPlace.none", { server: serverName })}</p>}
      {!q.isLoading && (!view || isReversed(view)) && !opId && (
        <p data-testid="takeover-needs-run" style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>
          {t("coolifyInPlace.needsRun")} <Link href="/import">{t("coolifyInPlace.needsRunLink")}</Link>
        </p>
      )}
      {view && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <Badge tone={view.status === "FAILED" ? "danger" : view.status === "VERIFIED" || view.status === "GIVEN_BACK" ? "ok" : "lapis"}>{t(`coolifyInPlace.status.${view.status}`)}</Badge>
            {view.failureCode && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{t(`coolifyInPlace.failure.${view.failureCode}`)}</span>}
          </div>
          <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t(`coolifyInPlace.hint.${view.status === "FAILED" && view.reversed ? "FAILED_REVERSED" : view.status}`)}</p>
          {/* the hub says what it is doing, not since when */}
          {doing && <OpProgress title={t(`inPlaceRun.phase.${doing.code}`, { name: doing.name ?? "", count: doing.count ?? 0 })} since={null} />}
          <CoolifySide side={view.coolifySide} status={view.status} />
          {view.runId && (
            <p data-testid="takeover-owned-by-run" role="note" style={{ margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>
              {t("coolifyInPlace.ownedByRun")}{" "}
              <Link href={`/import/runs/${encodeURIComponent(view.runId)}`} className="tg-link" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }}>
                {t("coolifyInPlace.openRun")}
              </Link>
            </p>
          )}
          {r && (
            <p data-testid="takeover-rollup" style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.5 }}>
              {t("coolifyInPlace.rollup", { apps: r.apps, skipped: r.skipped, domains: r.domains, tested: r.tested, checked: r.checked, issued: r.certs.issued })}
              {r.certs.kept > 0 && ` ${t("coolifyInPlace.rollupKept", { kept: r.certs.kept })}`}
            </p>
          )}
          {view.proxyConfig && <ProxyFilesNote config={view.proxyConfig} t={t} />}
          {dbr && dbr.total + dbr.skipped > 0 && (
            <p data-testid="takeover-db-rollup" style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.5 }}>
              {t("coolifyInPlace.database.rollup", { count: dbr.total, ok: dbr.ok, skipped: dbr.skipped })}
            </p>
          )}
          {svr && svr.total + svr.skipped > 0 && (
            <p data-testid="takeover-service-rollup" style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.5 }}>
              {t("coolifyInPlace.service.rollup", { count: svr.total, ok: svr.ok, skipped: svr.skipped })}
            </p>
          )}
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 10 }}>
            {view.items.map((i) => (
              <ItemRow key={i.itemRef} item={i} t={t} />
            ))}
          </ul>
          {verifyHasWork(view) && <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)" }}>{t("coolifyInPlace.verifyAgain")}</p>}
          {view.items.some((i) => !i.skipped && i.domains.length > 0) && (
            <p data-testid="takeover-cert-renew" role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>
              {t("coolifyInPlace.certRenewNote")}
            </p>
          )}
        </div>
      )}
      {picking && !!opId && op.isFetching && !op.data && <Working text={t("coolifyInPlace.rebuild.loading")} />}
      {picking && candidates.length > 0 && (
        <fieldset data-testid="rebuild-picker" style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12, margin: "14px 0 0", display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
          <legend style={{ fontSize: 13, fontWeight: 600, padding: "0 6px" }}>{t("coolifyInPlace.rebuild.title")}</legend>
          <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t("coolifyInPlace.rebuild.hint")}</p>
          {candidates.map((c) => (
            <label key={c.itemRef} style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 13, overflowWrap: "anywhere" }}>
              <CheckInput checked={selected.includes(c.itemRef)} onChange={() => setChosen(toggleChoice(selected, c.itemRef))} disabled={busy || exclusive.has(c.itemRef)} style={{ flexShrink: 0 }} />
              <span>
                {t("coolifyInPlace.rebuild.option", { name: c.name })}
                {exclusive.has(c.itemRef) && (
                  <span role="note" data-testid="rebuild-exclusive" style={{ display: "block", fontSize: 12, color: "var(--c-am)", lineHeight: 1.5 }}>{t("coolifyInPlace.rebuild.exclusive", { name: c.name })}</span>
                )}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
        {view?.status === "PLANNED" && !view.runId && (
          <Btn variant="ghost" onClick={() => plan.mutate()} disabled={busy} loading={plan.isPending} style={{ minHeight: 44 }}>
            {t("coolifyInPlace.action.replan")}
          </Btn>
        )}
        {actions.map((a) => (
          <Btn key={a} variant={a === "giveBack" ? "ghost" : "primary"} onClick={() => press(a)} disabled={busy} loading={busy && ((a === "plan" && plan.isPending) || (a === "test" && test.isPending) || (a === "verify" && verify.isPending))} style={{ minHeight: 44 }}>
            {label(a)}
          </Btn>
        ))}
      </div>
      {view && actions.includes("giveBack") && <p style={{ margin: "6px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("coolifyInPlace.giveBack.hint")}</p>}
      {typed && (
        <Modal onClose={() => !busy && setTyped(null)} ariaLabel={t(`coolifyInPlace.typed.${typed.kind}.title`)} width={460} closeOnBackdrop={false}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!confirmMatches(name, serverName) || busy) return;
              if (typed.kind === "swap") swap.mutate();
              else giveBack.mutate();
            }}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
          >
            <h2 style={{ fontSize: 15, fontWeight: 700, margin: 0 }}>{t(`coolifyInPlace.typed.${typed.kind}.title`)}</h2>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" }}>{t(`coolifyInPlace.typed.${typed.kind}.body`)}</p>
            <TypedConfirmField expected={serverName} value={name} onChange={setName} label={t("coolifyInPlace.typed.label", { name: serverName })} />
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <Btn variant="ghost" onClick={() => setTyped(null)} disabled={busy}>{t("common.cancel")}</Btn>
              <Btn type="submit" disabled={!confirmMatches(name, serverName) || busy} loading={swap.isPending || giveBack.isPending}>
                {t(`coolifyInPlace.typed.${typed.kind}.confirm`)}
              </Btn>
            </div>
          </form>
        </Modal>
      )}
    </SectionCard>
    {view && !isReversed(view) && (
      <div style={{ marginTop: 16 }}>
        <EnvIntegrityPanel serverId={serverId} />
      </div>
    )}
    </>
  );
}

/** The takeover the screen is about: a live one, else the latest. */
function current(list: TakeoverView[]): TakeoverView | null {
  return list.find((v) => v.status !== "GIVEN_BACK") ?? list[0] ?? null;
}

/** What Coolify's proxy serves from its own files: the ones Tugra does not carry keep the switch from starting, named with their hosts. */
function ProxyFilesNote({ config, t }: { config: NonNullable<TakeoverView["proxyConfig"]>; t: T }) {
  const blocking = config.files.filter((f) => f.state === "not_carried" || f.state === "unreadable");
  const line = blocking.map((f) => (f.routers.length ? `${f.file} (${[...new Set(f.routers.flatMap((r) => r.hosts))].join(", ")})` : f.file)).join("; ");
  if (config.unread) return <p data-testid="takeover-proxy-files" role="alert" style={{ margin: 0, fontSize: 12, color: "var(--c-r)", lineHeight: 1.5 }}>{t("coolifyInPlace.proxyFiles.unread")}</p>;
  if (blocking.length > 0) return <p data-testid="takeover-proxy-files" role="alert" style={{ margin: 0, fontSize: 12, color: "var(--c-r)", lineHeight: 1.5 }}>{t("coolifyInPlace.proxyFiles.blocked", { files: line })}</p>;
  return (
    <>
      {config.catchall && <p data-testid="takeover-proxy-files" style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t(config.catchall.kind === "redirect" ? "coolifyInPlace.proxyFiles.catchallRedirect" : config.catchall.errorPage ? (config.catchall.pageCarried ? "coolifyInPlace.proxyFiles.catchall503Page" : "coolifyInPlace.proxyFiles.catchall503PagePlain") : "coolifyInPlace.proxyFiles.catchall503")}</p>}
      {config.extraFlags.length > 0 && <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-am)", lineHeight: 1.5 }}>{t("coolifyInPlace.proxyFiles.flags", { flags: config.extraFlags.join(", ") })}</p>}
    </>
  );
}

function ItemRow({ item, t }: { item: TakeoverItemView; t: T }) {
  // an app with no domain (a worker, a cron runner, a bot) is switched with the others and judged by its container, never by a probe
  const worker = !item.skipped && (item.kind === undefined || item.kind === "app") && item.domains.length === 0;
  return (
    <li data-testid="takeover-item" style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{item.name}</strong>
        {item.kind === "database" ? <Badge tone="lapis">{t("coolifyInPlace.database.badge")}</Badge> : item.kind === "service" ? <Badge tone="lapis">{t("coolifyInPlace.service.badge")}</Badge> : <Badge>{t(`coolifyInPlace.build.${item.buildMode}`)}</Badge>}
        {item.exclusive && <Badge tone="warn">{t("coolifyInPlace.exclusive")}</Badge>}
        {item.afterSwitch && !worker && <Badge tone="warn">{t("coolifyInPlace.afterSwitch")}</Badge>}
        {worker && <Badge tone="warn">{t("coolifyInPlace.worker")}</Badge>}
        {worker && item.ready && <Badge tone={item.ready === "ok" ? "ok" : item.ready === "failed" ? "danger" : "muted"}>{t(`coolifyInPlace.workerReady.${item.ready}`)}</Badge>}
        {item.kind === "database" && item.verify && !item.skipped && <Badge tone={item.verify.state === "ok" ? "ok" : item.verify.state === "failed" ? "danger" : "muted"}>{t(`coolifyInPlace.database.verify.${item.verify.state}`)} ({t(`coolifyInPlace.database.level.${item.verify.level}`)})</Badge>}
        {item.kind === "database" && item.login && !item.skipped && <Badge tone={item.login.state === "same" ? "ok" : "danger"}>{t(`coolifyInPlace.database.login.${item.login.state}`)}</Badge>}
        {item.kind !== "service" && item.spec && !item.skipped && <Badge tone={item.spec.state === "same" ? "ok" : "danger"}>{t(`coolifyInPlace.database.spec.${item.spec.state}`)}</Badge>}
        {item.skipped && <Badge tone="danger">{t("coolifyInPlace.skipped")}</Badge>}
      </div>
      {item.spec?.state === "differs" && item.spec.flags && item.spec.flags.length > 0 && (
        <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-r)", lineHeight: 1.5 }}>{item.name}: {t("coolifyInPlace.database.specFlags", { flags: item.spec.flags.join(", ") })}</p>
      )}
      {item.envCarried && item.envCarried.length > 0 && (
        <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5, overflowWrap: "anywhere" }}>{item.name}: {t("coolifyInPlace.envCarried", { names: item.envCarried.join(", ") })}</p>
      )}
      {item.exactImage && <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5, overflowWrap: "anywhere" }}>{item.name}: {exactImageText(t, item.exactImage)}</p>}
      {item.kind === "database" && item.verify?.state === "failed" && item.verify.reason && (
        <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-r)", lineHeight: 1.5 }}>{item.name}: {t(`coolifyInPlace.database.reason.${item.verify.reason}`)}</p>
      )}
      {item.issues?.map((c) => (
        <p key={c} role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-am)", lineHeight: 1.5 }}>{t(`coolifyInPlace.issue.${c}`)}</p>
      ))}
      {!item.skipped && item.kind === "service" && item.members && item.members.length > 0 && (
        <div data-testid="takeover-members" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("coolifyInPlace.service.members")}</span>
          {!item.members.some((m) => m.spec) && (
            <span data-testid="takeover-service-runtime" role="note" style={{ fontSize: 12, color: "var(--c-am)", lineHeight: 1.5 }}>
              {t("coolifyInPlace.service.runtimeNote")}
            </span>
          )}
          {item.members.map((m) => (
            <div key={m.name} data-testid="takeover-member" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
              <span className="mono" style={{ overflowWrap: "anywhere", flex: "1 1 120px" }}>{m.name}</span>
              <Badge tone={m.ready === "ok" ? "ok" : m.ready === "failed" ? "danger" : "muted"}>{t(`coolifyInPlace.service.member.ready.${m.ready}`)}</Badge>
              {m.verify && (
                <Badge tone={m.verify.state === "ok" ? "ok" : m.verify.state === "failed" ? "danger" : "muted"}>
                  {t(`coolifyInPlace.database.verify.${m.verify.state}`)} ({t(`coolifyInPlace.database.level.${m.verify.level}`)})
                </Badge>
              )}
              {m.spec && <Badge tone={m.spec.state === "same" ? "ok" : "warn"}>{t(`coolifyInPlace.service.spec.${m.spec.state}`)}</Badge>}
              {m.spec?.state === "differs" && m.spec.flags && m.spec.flags.length > 0 && (
                <span role="note" style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-am)", lineHeight: 1.5 }}>
                  {m.name}: {t("coolifyInPlace.service.specFlags", { flags: m.spec.flags.join(", ") })}
                </span>
              )}
              {m.verify?.state === "failed" && m.verify.reason && (
                <span role="note" style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-r)", lineHeight: 1.5 }}>{m.name}: {t(`coolifyInPlace.database.reason.${m.verify.reason}`)}</span>
              )}
            </div>
          ))}
        </div>
      )}
      {!item.skipped &&
        item.domains.map((d) => (
          <div key={d.host} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
            <span className="mono" style={{ overflowWrap: "anywhere", flex: "1 1 160px" }}>{d.host}</span>
            <Badge tone={CHECK_TONE[d.tempCheck]}>{t("coolifyInPlace.testShort")}: {t(`coolifyInPlace.check.${d.tempCheck}`)}</Badge>
            <Badge tone={CHECK_TONE[d.finalCheck]}>{t("coolifyInPlace.afterShort")}: {t(`coolifyInPlace.check.${d.finalCheck}`)}</Badge>
            <Badge tone={CERT_TONE[d.cert]}>{t(`coolifyInPlace.cert.${d.cert}`)}</Badge>
          </div>
        ))}
    </li>
  );
}
