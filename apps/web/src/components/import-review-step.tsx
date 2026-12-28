"use client";

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Save, Undo2 } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { SectionCard, Btn, Spinner } from "./ui";
import { useToast } from "./toast";
import { useConfirm } from "./confirm";
import { ImportMappingTable, type ReviewFilter } from "./import-mapping-table";
import { ImportBulkBar } from "./import-bulk-bar";
import { ImportConflictsPanel } from "./import-conflicts-panel";
import { ImportMappingIo } from "./import-mapping-io";
import { useProjectChoices } from "./project-picker";
import { useIsPro } from "../hooks/useIsPro";
import { applyScopeToDoc, mappedTeamsOf, projectChoicesFor, type ImportScope } from "../lib/import-scope";
import { recoveryOf, type ImportRecovery } from "../lib/import-recovery";
import {
  applyBulk,
  boundValueCount,
  buildTemplate,
  canApply,
  emptyDoc,
  initMappingState,
  mappableItems,
  mappingReducer,
  moveRows,
  removeOrphans,
  resetAll,
  resetItem,
  reviewCounts,
  setAck,
  setItemField,
  setPasswordFrom,
  setSecret,
} from "../lib/import-mapping";
import { isConsentRequired, isEnvAgentUpdateRequired } from "../lib/coolify-agent";
import type { ImportApplyExtras, ImportMappingDoc, ImportPlan, ImportRemoteKind, ImportResolved, Team } from "../lib/types";
import { formatDateTime } from "../lib/format-time";
import { cn } from "@/lib/cn";
import { Button } from "@/components/shadcn/button";
import { CheckInput, NativeSelect } from "@/components/native-controls";

const label: React.CSSProperties = { display: "block", fontSize: 12, color: "var(--c-tx3)", margin: "0 0 4px" };
const field: React.CSSProperties = { width: "100%", minHeight: 44, padding: "8px 10px", fontSize: 14, background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx)", fontFamily: "inherit", boxSizing: "border-box" };
const FILTERS: ReviewFilter[] = ["all", "changed", "conflicts", "excluded"];

interface ResolveState {
  resolved: ImportResolved | null;
  key: string | null;
  pending: boolean;
  error: string | null;
  /** Set when the resolve failed because the source changed or the session ended: the step offers the way out instead of the raw sentence. */
  recovery?: ImportRecovery | null;
}

/** The "Review & rename" step: edit names and placement, see conflicts against the target, then apply. The hub's
 *  resolve is authoritative and bound to a mappingHash; Apply is only enabled on a fresh, error-free, fully
 *  acknowledged resolve. Everything here changes names and placement only. */
export function ImportReviewStep({
  plan,
  kind,
  sessionId,
  servers,
  teams,
  applyExtras,
  importScope,
  initialServerId,
  onServerChange,
  onApplied,
  onBack,
  onConsentRequired,
  onRecheck,
  onSessionEnded,
}: {
  plan: ImportPlan;
  kind: ImportRemoteKind;
  sessionId: string;
  servers: Array<{ id: string; name: string; teamId: string }>;
  teams: Team[];
  /** The plan step's env acks / service choices / data modes: sent with the resolve (acks, data modes) and with BOTH
   *  applies so the hub re-plans to the same hash and honours what the operator chose there. */
  applyExtras?: ImportApplyExtras;
  /** The first step's choice: what is in, where each source server goes. Out-of-scope apps and databases start excluded (the review can bring them back); out-of-scope services are skipped and come back only through Change on the preview. */
  importScope?: ImportScope | null;
  /** The target server picked here before; and its change, so the plan step offers the secret stores of the right team. */
  initialServerId?: string;
  onServerChange?: (serverId: string) => void;
  onApplied: (opId: string) => void;
  onBack: () => void;
  /** The hub refused the apply for want of the consent for secret values: the plan step can ask for it again. */
  onConsentRequired?: () => void;
  /** The source changed since the plan was read: read it again (the screen stays where it is, and resolves again on the new plan). */
  onRecheck?: () => void;
  /** The hub session ended: back to the connect form. */
  onSessionEnded?: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const scopeKey = plan.mapping?.scopeKey ?? "";
  const scope = useMemo(() => ({ sourceKind: kind, ...(scopeKey ? { scopeKey } : {}) }), [kind, scopeKey]);

  // What the first step chose is the move: out-of-scope items start excluded and in-scope ones included, whatever a saved profile of an
  // earlier (partial) move says. Loading a file, resetting and the bulk "Reset" go back to that choice, not to "everything".
  const inScopeDoc = (d: ImportMappingDoc) => (importScope ? applyScopeToDoc(d, plan, importScope.inScope) : d);
  const [state, dispatch] = useReducer(mappingReducer, undefined, () => initMappingState(inScopeDoc(plan.mapping?.stored ? { ...plan.mapping.stored, scope } : emptyDoc(scope))));
  // items the saved profile left out that this move covers: they are in again, and the owner is told
  const reincluded = useMemo(() => {
    const stored = plan.mapping?.stored;
    if (!stored || !importScope) return 0;
    return Object.entries(stored.items).filter(([ref, v]) => v.include === false && importScope.inScope.has(ref)).length;
    // the profile is read once, when the step opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const doc = state.doc;
  const [serverId, setServerId] = useState(() => {
    const allowedIds = (() => {
      const teamsOf = importScope ? mappedTeamsOf(plan, importScope.inScope) : [];
      return teamsOf.length > 0 && !importScope?.serverMap ? servers.filter((s) => teamsOf.includes(s.teamId)) : servers;
    })();
    if (initialServerId && allowedIds.some((s) => s.id === initialServerId)) return initialServerId;
    return importScope?.defaultServerId && allowedIds.some((s) => s.id === importScope.defaultServerId) ? importScope.defaultServerId : allowedIds[0]?.id ?? "";
  });
  const serverMap = importScope?.serverMap;
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [reconcile, setReconcile] = useState(false);
  const [ignoreSaved, setIgnoreSaved] = useState(false);
  const [storedVersion, setStoredVersion] = useState<number | null>(plan.mapping?.storedVersion ?? null);
  const [bannerShown, setBannerShown] = useState(!!plan.mapping?.stored);
  const [nonce, setNonce] = useState(0);
  const [rs, setRs] = useState<ResolveState>({ resolved: null, key: null, pending: false, error: null });
  const first = useRef(true);

  const template = useMemo(() => buildTemplate(plan, scope), [plan, scope]);
  const items = useMemo(() => mappableItems(plan), [plan]);
  const nameOf = (ref: string) => items.find((i) => i.itemRef === ref)?.name ?? ref;
  // With a team mapping, the in-scope items go only to servers of the Tugra team(s) their Coolify team was mapped to.
  const mappedTeams = useMemo(() => (importScope ? mappedTeamsOf(plan, importScope.inScope) : []), [plan, importScope]);
  const choosable = useMemo(() => (mappedTeams.length > 0 && !importScope?.serverMap ? servers.filter((s) => mappedTeams.includes(s.teamId)) : servers), [servers, mappedTeams, importScope]);
  const target = servers.find((s) => s.id === serverId);
  const targetTeam = teams.find((x) => x.id === target?.teamId)?.name ?? target?.teamId ?? "";

  // Stores the hub would accept: of the target server's team, with the right to use them.
  const { isPro } = useIsPro();
  const { data: secretProviders = [] } = useQuery({ queryKey: ["secretProviders"], queryFn: () => api.listSecretProviders(), enabled: isPro });
  const stores = isPro && Array.isArray(secretProviders) ? secretProviders.filter((p) => p.canWrite && p.teamId === target?.teamId) : [];
  // A stack's variables were bound on the plan step: a store of another team than its target server's is refused by the hub, so it is said here.
  const strayStacks = !serverMap && Array.isArray(secretProviders)
    ? Object.entries(applyExtras?.serviceChoices ?? {}).filter(([, c]) => {
        const team = servers.find((s) => s.id === (c.targetServerId || serverId))?.teamId;
        return !c.skip && Object.values(c.secrets ?? {}).some((b) => { const p = secretProviders.find((x) => x.id === b.providerId); return !!p && p.teamId !== team; });
      })
    : [];
  const existingProjects = useProjectChoices(target?.teamId);
  const projectChoices = useMemo(() => projectChoicesFor(existingProjects, rs.resolved?.projects, (plan.preflight?.projects ?? []).map((p) => p.name)), [existingProjects, rs.resolved, plan.preflight?.projects]);

  const { data: stored } = useQuery({ queryKey: ["import-mapping", sessionId], queryFn: () => api.importMappingGet(sessionId), enabled: bannerShown });

  // Debounced, authoritative resolve (instant on entry). A stale response is dropped via `cancelled`.
  // the plan hash is part of it: a plan read again resolves again
  const docKey = useMemo(() => JSON.stringify([doc, serverId, reconcile, nonce, serverMap ?? null, plan.planHash]), [doc, serverId, reconcile, nonce, serverMap, plan.planHash]);
  useEffect(() => {
    if (!serverId || ignoreSaved) return;
    let cancelled = false;
    setRs((s) => ({ ...s, pending: true, error: null }));
    const handle = setTimeout(
      () => {
        api
          .importResolve({ sessionId, sourceKind: kind, planHash: plan.planHash, targetServerId: serverId, reconcile, ...(serverMap ? { serverMap } : {}), ...(applyExtras?.acks ? { acks: applyExtras.acks } : {}), ...(applyExtras?.dbDataModes ? { dbDataModes: applyExtras.dbDataModes } : {}), mapping: doc })
          .then((r) => !cancelled && setRs({ resolved: r, key: docKey, pending: false, error: null }))
          .catch((e) => !cancelled && setRs((s) => ({ ...s, pending: false, error: (e as Error).message, recovery: recoveryOf(e) })));
      },
      first.current ? 0 : 800,
    );
    first.current = false;
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
    // docKey covers doc/serverId/reconcile/nonce
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, ignoreSaved]);

  const resolved = rs.resolved;
  const boundCount = ignoreSaved ? 0 : boundValueCount(resolved);
  const counts = reviewCounts(resolved);
  const fresh = rs.key === docKey && !rs.pending;
  const gateOk = strayStacks.length > 0 ? false : ignoreSaved ? !!serverId : canApply({ fresh, inFlight: rs.pending, hasTarget: !!serverId, resolved });
  const driftCount = resolved?.effective.filter((e) => e.status === "already_imported" && e.drift?.length).length ?? 0;

  const edit = (next: ImportMappingDoc) => dispatch({ type: "edit", doc: next });

  const save = useMutation({
    mutationFn: () => api.importMappingPut(sessionId, { mapping: doc, ...(storedVersion ? { expectedVersion: storedVersion } : {}) }),
    onSuccess: (r) => {
      setStoredVersion(r.version);
      toast(t("import.review.profileSaved", { version: r.version }), "success");
      void qc.invalidateQueries({ queryKey: ["import-mapping", sessionId] });
    },
    onError: (e) => toast(errText(e, t), "error"),
  });
  const discard = useMutation({
    mutationFn: () => api.importMappingDelete(sessionId),
    onSuccess: () => {
      setBannerShown(false);
      setStoredVersion(null);
      edit(inScopeDoc(emptyDoc(scope)));
      toast(t("import.review.profileDiscarded"), "success");
    },
    onError: (e) => toast(errText(e, t), "error"),
  });

  const apply = useMutation({
    mutationFn: () =>
      ignoreSaved
        ? api.importApply({ sourceKind: kind, sessionId, targetServerId: serverId, planHash: plan.planHash, ...applyExtras, ...(serverMap ? { serverMap } : {}), ignoreStoredMapping: true })
        : api.importApply({ sourceKind: kind, sessionId, targetServerId: serverId, planHash: plan.planHash, ...applyExtras, ...(serverMap ? { serverMap } : {}), mapping: doc, mappingHash: resolved!.mappingHash, ...(reconcile ? { reconcile: true } : {}) }),
    onSuccess: (r) => {
      // The hub echoes whether it applied the mapping; an old hub that ignored it must not pass silently.
      if (!ignoreSaved && r.mappingApplied !== true) toast(t("import.review.notApplied"), "error");
      onApplied(r.opId);
    },
    onError: (e) => {
      if (isConsentRequired(e)) {
        // The consent for secret values no longer stands: back to the plan, where it can be allowed again.
        toast(t("coolifySecrets.error.consent_required"), "error");
        onConsentRequired?.();
        return;
      }
      if (isEnvAgentUpdateRequired(e)) {
        toast(t("coolifySecrets.error.env_agent_update_required"), "error");
        return;
      }
      const recovery = recoveryOf(e);
      if (recovery === "plan_changed" && onRecheck) {
        // the source moved: read it again here (the edits stay) instead of answering the same 409 on every retry
        toast(t("import.recover.planChanged"), "error");
        onRecheck();
        return;
      }
      if (recovery === "session_ended" && onSessionEnded) {
        toast(t("import.recover.sessionEnded"), "error");
        onSessionEnded();
        return;
      }
      toast(errText(e, t), "error");
      if ((e as { code?: string }).code === "import.mapping_changed") setNonce((n) => n + 1); // re-resolve against the new state
    },
  });

  const onApply = async () => {
    const body = ignoreSaved
      ? t("import.review.confirmBodyLegacy")
      : t("import.review.confirmBody", { renamed: counts.renamed, moved: counts.moved, excluded: counts.excluded, aliased: counts.aliased, projects: counts.newProjects, environments: counts.newEnvironments });
    const ok = await confirm({ title: t("import.review.confirmTitle"), body: boundCount ? `${body} ${t("import.review.secrets.confirm", { count: boundCount })}` : body });
    if (ok) apply.mutate();
  };

  const focusItem = (ref: string) => {
    const el = Array.from(document.querySelectorAll<HTMLElement>("[data-itemref]")).find((n) => n.getAttribute("data-itemref") === ref);
    el?.scrollIntoView?.({ block: "center" });
    el?.focus();
  };

  // Servers grouped by their team (the target team is derived from the chosen server — read-only).
  const byTeam = useMemo(() => {
    const m = new Map<string, typeof servers>();
    for (const s of choosable) m.set(s.teamId, [...(m.get(s.teamId) ?? []), s]);
    return [...m.entries()];
  }, [choosable]);

  const applyLabel = ignoreSaved ? t("import.review.apply") : t("import.review.applyCounts", { apps: counts.apps, databases: counts.databases, excluded: counts.excluded });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, maxWidth: 960 }}>
      <SectionCard
        title={t("import.review.title")}
        desc={t("import.review.subtitle")}
        right={<Btn variant="ghost" onClick={onBack}>{t("import.review.back")}</Btn>}
        style={{ padding: 20, marginBottom: 0 }}
      >
        {bannerShown && (
          <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, marginBottom: 14, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
            <span style={{ flex: 1, minWidth: 200 }}>
              {stored?.lastAppliedAt
                ? t("import.review.profileLoaded", { version: storedVersion ?? stored.version ?? 1, date: formatDateTime(stored.lastAppliedAt) })
                : t("import.review.profileLoadedNever", { version: storedVersion ?? 1 })}
            </span>
            <Btn variant="ghost" onClick={() => discard.mutate()} loading={discard.isPending}>{t("import.review.profileDiscard")}</Btn>
            <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 32, cursor: "pointer" }}>
              {/* the scope the user chose lives in the mapping: ignoring the saved one would widen a narrowed move to everything */}
              <CheckInput checked={ignoreSaved && !importScope?.narrowed} disabled={!!importScope?.narrowed} onChange={(e) => setIgnoreSaved(e.target.checked)} />
              {importScope?.narrowed ? t("import.review.scopeKept") : t("import.review.ignoreSaved")}
            </label>
          </div>
        )}

        {bannerShown && reincluded > 0 && <p role="status" data-testid="profile-reincluded" style={{ fontSize: 12, color: "var(--c-am)", margin: "0 0 12px" }}>{t("import.review.profileReincluded", { count: reincluded })}</p>}

        {serverMap ? (
          <>
            <div style={label}>{t("import.review.placement")}</div>
            <ul style={{ margin: "0 0 4px", padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
              {Object.entries(serverMap).map(([ref, id]) => (
                <li key={ref}>{t("import.review.placementRow", { from: sourceHostName(plan, ref, t), to: servers.find((x) => x.id === id)?.name ?? id })}</li>
              ))}
            </ul>
          </>
        ) : (
          <label style={label} htmlFor="imp-review-target">{t("import.review.targetServer")}</label>
        )}
        {serverMap ? null : choosable.length === 0 ? (
          <p style={{ fontSize: 12, color: "var(--c-am)", margin: "0 0 8px" }}>{t("import.review.noTarget")}</p>
        ) : (
          <NativeSelect id="imp-review-target" style={{ ...field, maxWidth: 360 }} value={serverId} onChange={(e) => { setServerId(e.target.value); onServerChange?.(e.target.value); }}>
            {byTeam.map(([tid, list]) => (
              <optgroup key={tid} label={teams.find((x) => x.id === tid)?.name ?? tid}>
                {list.map((sv) => (
                  <option key={sv.id} value={sv.id}>{sv.name}</option>
                ))}
              </optgroup>
            ))}
          </NativeSelect>
        )}
        {target && <p style={{ fontSize: 12, margin: "6px 0 0" }}>{t("import.review.targetTeam", { team: targetTeam })}</p>}
        <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 14px" }}>{t("import.review.targetTeamHint")}</p>

        {ignoreSaved ? (
          <p style={{ fontSize: 12, color: "var(--c-am)" }}>{t("import.review.confirmBodyLegacy")}</p>
        ) : (
          <>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 10 }}>
              <div style={{ flex: "1 1 200px", minWidth: 160 }}>
                <label htmlFor="imp-review-search" style={label}>{t("import.review.searchLabel")}</label>
                <input id="imp-review-search" type="search" style={{ ...field }} value={search} placeholder={t("import.review.search")} onChange={(e) => setSearch(e.target.value)} autoComplete="off" />
              </div>
              <div role="radiogroup" aria-label={t("import.review.filter.label")} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {FILTERS.map((f) => (
                  <Button key={f} variant={filter === f ? "default" : "outline"} size="sm" role="radio" aria-checked={filter === f} onClick={() => setFilter(f)} className={cn("h-auto min-h-11 cursor-pointer px-3 py-1.5 text-xs font-semibold", filter !== f && "bg-(--c-el) dark:bg-(--c-el)")}>
                    {t(`import.review.filter.${f}`)}
                  </Button>
                ))}
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
              <Btn variant="ghost" icon={Undo2} onClick={() => dispatch({ type: "undo" })} disabled={state.past.length === 0}>{t("import.review.undo")}</Btn>
              <Btn variant="ghost" onClick={() => edit(inScopeDoc(resetAll(doc)))} disabled={Object.keys(doc.items).length === 0 && doc.acks.length === 0}>{t("import.review.resetAll")}</Btn>
              <ImportBulkBar
                projects={projectChoices}
                count={items.length}
                label={t("import.review.bulk.title")}
                onApply={(op) => {
                  const next = applyBulk(doc, items.map((i) => ({ itemRef: i.itemRef, sourceName: i.name, name: doc.items[i.itemRef]?.name ?? i.name, environment: resolved?.effective.find((e) => e.itemRef === i.itemRef)?.environment ?? null })), op);
                  // "Reset" goes back to what the first step chose; "Include" is the owner bringing everything back on purpose
                  edit(op.type === "reset" ? inScopeDoc(next) : next);
                }}
              />
              <Btn variant="ghost" icon={Save} onClick={() => save.mutate()} loading={save.isPending}>{t("import.review.saveProfile")}</Btn>
            </div>
            <ImportMappingIo doc={doc} template={template} kind={kind} scopeKey={scopeKey} onLoad={(d) => edit(inScopeDoc({ ...d, scope }))} />

            <div aria-live="polite" style={{ fontSize: 12, color: "var(--c-tx3)", margin: "12px 0" }}>
              {rs.pending ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Spinner /> {t("import.review.recomputing")}</span>
              ) : (
                t("import.review.live", { apps: counts.apps, databases: counts.databases, renamed: counts.renamed, moved: counts.moved, excluded: counts.excluded, errors: counts.errors, warnings: counts.warnings })
              )}
            </div>
            {rs.error && rs.recovery === "plan_changed" && onRecheck ? (
              <div role="alert" data-testid="review-plan-changed" style={{ fontSize: 12, color: "var(--c-am)", marginBottom: 8, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ flex: "1 1 220px" }}>{t("import.recover.reviewPlanChanged")}</span>
                <Btn variant="ghost" onClick={onRecheck}>{t("import.recover.readAgain")}</Btn>
              </div>
            ) : rs.error && rs.recovery === "session_ended" && onSessionEnded ? (
              <div role="alert" data-testid="review-session-ended" style={{ fontSize: 12, color: "var(--c-am)", marginBottom: 8, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ flex: "1 1 220px" }}>{t("import.recover.reviewSessionEnded")}</span>
                <Btn variant="ghost" onClick={onSessionEnded}>{t("import.recover.connectAgain")}</Btn>
              </div>
            ) : (
              rs.error && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginBottom: 8 }}>{t("import.review.resolveFailed", { message: rs.error })}</div>
            )}

            <div style={{ fontSize: 12, color: "var(--c-tx3)", display: "flex", flexDirection: "column", gap: 2, marginBottom: 12 }}>
              <span>{t("import.review.hint.rename")}</span>
              <span>{t("import.review.hint.envRemap")}</span>
              <span>{t("import.review.hint.alias")}</span>
              <span>{t("import.review.hint.database")}</span>
            </div>

            <ImportMappingTable
              plan={plan}
              doc={doc}
              resolved={resolved}
              search={search}
              filter={filter}
              projects={projectChoices}
              onEdit={(ref, f, v, src) => edit(setItemField(doc, ref, f, v, src))}
              onResetItem={(ref) => edit(inScopeDoc(resetItem(doc, ref)))}
              onBulk={(rows, op) => {
                const next = applyBulk(doc, rows, op);
                edit(op.type === "reset" ? inScopeDoc(next) : next);
              }}
              onMoveGroup={(rows, project) => edit(moveRows(doc, rows, project))}
              stores={stores}
              onSecret={(ref, key, from) => edit(setSecret(doc, ref, key, from))}
              onPassword={(ref, from) => edit(setPasswordFrom(doc, ref, from))}
            />

            <div style={{ marginTop: 16 }}>
              <ImportConflictsPanel
                resolved={resolved}
                nameOf={nameOf}
                onAck={(k, on) => edit(setAck(doc, k, on))}
                onFocusItem={focusItem}
                onRemoveOrphan={(ref) => edit(removeOrphans(doc, [ref]))}
                onRemoveAllOrphans={() => edit(removeOrphans(doc, resolved?.orphans ?? []))}
              />
            </div>

            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, margin: "14px 0 0", cursor: "pointer", minHeight: 32 }}>
              <CheckInput checked={reconcile} onChange={(e) => setReconcile(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <span style={{ fontSize: 13 }}>{t("import.review.reconcile")}</span>
                <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}>{t("import.review.reconcileHelp")}</span>
                {driftCount > 0 && <span style={{ display: "block", fontSize: 12, color: "var(--c-am)" }}>{t("import.review.reconcileNote", { count: driftCount })}</span>}
              </span>
            </label>
            <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "12px 0 0" }}>{t("import.review.hint.treeKept")}</p>
          </>
        )}

        {boundCount > 0 && <p data-testid="review-bound-count" style={{ fontSize: 12, margin: "12px 0 0" }}>{t("import.review.secrets.confirm", { count: boundCount })}</p>}

        {strayStacks.length > 0 && (
          <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", margin: "12px 0 0", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <span>{t("import.review.secrets.otherTeam", { count: strayStacks.length, names: strayStacks.map(([ref, c]) => c.name || plan.items.find((i) => i.itemRef === ref)?.name || ref).join(", ") })}</span>
            <Btn variant="ghost" onClick={onBack}>{t("import.review.back")}</Btn>
          </div>
        )}
        <div style={{ marginTop: 14, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <Btn onClick={onApply} disabled={!gateOk} loading={apply.isPending} style={{ minHeight: 44 }}>
            {apply.isPending ? t("import.review.applying") : applyLabel}
          </Btn>
          {!gateOk && !ignoreSaved && !rs.pending && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("import.review.applyBlocked")}</span>}
        </div>
        <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t("import.review.hint.scopeOnly")}</p>
      </SectionCard>
    </div>
  );
}

/** The source server's name as the plan lists it, else its ref. */
function sourceHostName(plan: ImportPlan, ref: string, t: (k: string) => string): string {
  return plan.preflight?.hosts?.find((h) => h.ref === ref)?.name || (ref === "_" ? t("import.scope.unknownHost") : ref);
}

/** A user-facing message for a failed call: the hub's mapping codes get a fixed translation, anything else its message. */
function errText(e: unknown, t: (k: string, v?: Record<string, string | number>) => string): string {
  const code = (e as { code?: string }).code;
  if (code && /^import\.mapping_/.test(code)) return t(`import.review.err.${code.slice("import.".length)}`);
  return (e as Error).message;
}
