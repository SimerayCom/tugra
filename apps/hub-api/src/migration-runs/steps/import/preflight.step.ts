/**
 * Step 1, PREFLIGHT (P7 lane A, rollback FREE): everything knowable before anything is created, as one gate.
 *
 * It re-plans the source (read-only), checks that the plan is still the one the operator reviewed, surfaces every importer
 * blocker (the ackable ones through a typed approval, the rest hard), reads the mapping and the target server's readiness
 * (agent, capabilities, ACME email, DNS credential and zone coverage, Cloudflare SSL mode) and counts what cannot move
 * automatically (bind mounts, manual data, skipped services, object stores). It writes nothing: the dry-run of the whole
 * run IS this step.
 */
import { Inject, Injectable, OnModuleInit, Optional } from "@nestjs/common";
import { validateAcmeEmail } from "../../../deploy/panel-router";
import type { ImportPlanResponse } from "../../../importer/importer.service";
import type { ResolvedMapping } from "../../../importer/import-mapping";
import type { ServicePreview } from "../../../importer/service-preview";
import type { ApprovalBinding, DryRunItem, GateCheck, GateResult, SourceBaseline } from "../../core/dto";
import {
  SOURCE_VERSION_SUPPORT,
  STEP_HANDLERS,
  RunLeaseLostError,
  classifySourceVersion,
  deployConcurrencyOf,
  makeGate,
  resolveOwnerInput,
  targetServerFor,
  targetServerIdsOf,
  type ActResult,
  type CompResult,
  type Observation,
  type RunSnapshot,
  type StepContext,
  type StepHandler,
  type StepHandlerRegistry,
} from "../../core/run-contract";
import { SESSION_EXPIRED_CODE, applyAcks, hashOf } from "../../core/run-logic";
import { IMPORT_STEPS_PORT, type ImportStepsPort, type RegistryPull, type SessionState, type TargetFacts } from "./import-ports";
import { APP_FILE_MOUNT_RISK } from "../../../importer/import-planner";
import { Memo, failureOf, includedItems, isPassive, itemsFromChecks, softenAckable, unackedBlockers } from "./step-utils";
import { deployWindow } from "./baseline/build-window";
import { preflightCrossCheck } from "./baseline/preflight-crosscheck";
import { outsideConsumerChecks, type OutsideConsumer } from "./baseline/outside-consumers";
import { scopedPreflight } from "./scoped-preflight";
import { bindingOf, driftEmpty, rebasedExclusions, scopeDrift, type ScopeBinding, type ScopeDrift } from "../../core/scope-binding";
import type { RunApplyInput } from "../../core/dto";
import { emptyHostView, loadHostView, type HostView } from "../data/inventory/host-view";
import { HOST_REPORT_PORT, type HostReportPort } from "../data/inventory/inventory-contract";
import { floatingImages, imageParams } from "./baseline/image-pins";
import { isInPlaceRun } from "../inplace/inplace-run-logic";
import { RUN_HINTS, type RunHint, type RunHintStore } from "./baseline/run-hints";
import { baselineItemRef, buildSourceBaseline, isDegradedAtSource, sameBaseline } from "./baseline/source-health";
import { isWorker, markConflicts, unmatchedMarks, workerMarks, workerSets } from "./baseline/workers";
import { RunAbortRequestedError } from "../../core/run-engine.service";
import { serverRefOfItemRef } from "../../../importer/server-map";
import { classifyHosts, gib, isNewerThanTested, lowDisk, osLabel, parseOsRelease, testedOsLabel, DISK_READING_MAX_AGE_SEC, TARGET_MIN_FREE_BYTES } from "./baseline/host-class";

const MEMO_MS = 60_000;

/** The same rule the proxy applies (`validateAcmeEmail`): a syntactically valid address on a non-placeholder domain. */
function isRealAcmeEmail(v: string): boolean {
  try {
    validateAcmeEmail(v);
    return true;
  } catch {
    return false;
  }
}
const CAPS_NEEDED = ["deploy", "database"] as const;

/** A mapping conflict the owner must accept: its code, the key the mapping records an acceptance under, and what the sentence names. */
export interface UnackedMapping {
  code: string;
  ackKey: string;
  params: Record<string, string | number>;
}
/** A project that already exists only because earlier runs of the same source created it: merging into it needs no acceptance. */
export interface SiblingProject {
  project: string;
  /** The import operations that put resources in it. */
  ops: string[];
}

/** The gate code that words each mapping conflict (an unknown code keeps the generic sentence). */
const MAPPING_ACK_CODE: Record<string, string> = {
  "project.merge_existing": "preflight.mapping-merge-existing",
  "project.merge_sources": "preflight.mapping-merge-sources",
  "name.duplicate": "preflight.mapping-name-duplicate",
  "item.imported_elsewhere": "preflight.mapping-imported-elsewhere",
};
/** The gate check id of a mapping acknowledgement: short and stable (an approval's ack ids are capped at 80), one per conflict key. */
export const mappingAckId = (u: Pick<UnackedMapping, "code" | "ackKey">): string => `preflight.mapping-ack.${u.code}.${hashOf(u.ackKey).slice(0, 10)}`;

export interface PreflightObs extends Observation {
  session: SessionState;
  plan: ImportPlanResponse | null;
  /** A stable code when the plan could not be read. */
  planError: string | null;
  target: TargetFacts | null;
  mapping: { hashChanged: boolean; orphans: number; errors: string[]; unacked: UnackedMapping[]; siblings?: SiblingProject[] } | null;
  storedMappingBlocks: boolean;
  services: ServicePreview[] | null;
  /**
   * The source's version as PREFLIGHT sees it now: the live read, else the one stored at create. `null` = unknown. Left
   * `undefined` only by callers that did not observe (the pure check list then says nothing about the version).
   */
  sourceVersion?: string | null;
  /** The source health baseline: `undefined` = the port has no such read at all (nothing to say), `unavailable` = it failed or the source has none. */
  baseline?: { state: "captured"; baseline: SourceBaseline } | { state: "unavailable" };
  /** The run's hints (image digests, job-runner marks). */
  hints?: readonly RunHint[];
  /** The stored host reports of the run (the inventory the docker-vs-API cross-check reads); absent = none were read. */
  hosts?: HostView;
  /** A real run on an agent session: does the owner's consent for secret values stand? `missing` fails the gate (the run page shows the consent card). `undefined` = not asked, or nothing to consent to. */
  consent?: "ok" | "missing";
  /** The other target servers of a multi-host run (the `serverMap`'s), each with what PREFLIGHT could read of it; `facts: null` = unreadable. */
  extraTargets?: Array<{ serverId: string; facts: TargetFacts | null }>;
  /** The plan's registry images: can the target pull each without a login, and does the team hold one. Absent = not checked. */
  registries?: RegistryPull[];
  /** In place: the containers outside the move that name a moved database by its source uuid. Absent = not checked; null = unreadable. */
  dbUsers?: OutsideConsumer[] | null;
  /**
   * A scoped run whose fleet-wide plan hash moved: how its OWN items differ, and the apply input it would be re-bound to (the items elsewhere
   * left out, the mapping re-hashed on the live plan). An empty drift is re-bound at once; any other drift waits for the owner's acceptance.
   */
  rebind?: { drift: ScopeDrift; applyInput: RunApplyInput; binding: ScopeBinding };
}

/** The source uuid of a plan item (`kind:server:uuid`). */
const uuidOf = (itemRef: string): string => itemRef.split(":").slice(2).join(":");

/** In place: every container outside the move that reaches a moved database by its Coolify name (it loses it at the switch). */
export function dbUserChecks(run: RunSnapshot, obs: PreflightObs, plan: ImportPlanResponse): GateCheck[] {
  if (!isInPlaceRun(run) || obs.dbUsers === undefined) return [];
  const dbs = includedItems(plan, run).filter((i) => i.kind === "database");
  return outsideConsumerChecks(obs.dbUsers, new Map(dbs.map((d) => [uuidOf(d.itemRef), d.name] as const)));
}

/**
 * A registry image that needs a login the team does not have: a copy pulls it on the target after the freeze, and that deploy would fail,
 * so the run does not start until the registry is added in Tugra (the import then links it to the app). In place the running image is
 * kept, so it is a warning: the first redeploy or rollback that pulls would fail. The apps are named; the registry login is never read.
 */
export function registryChecks(run: RunSnapshot, obs: PreflightObs, plan: ImportPlanResponse): GateCheck[] {
  if (!obs.registries?.length) return [];
  const inPlace = isInPlaceRun(run);
  const appsOf = (image: string): string[] => includedItems(plan, run).filter((i) => i.kind === "app" && i.proposed.image === image).map((i) => i.name);
  const out: GateCheck[] = [];
  for (const r of obs.registries) {
    // the target could not tell (the registry did not answer, timed out, or said something else): never silent, a copy might fail after the freeze
    if (r.state === "unknown" && !r.teamLogin) {
      out.push({ id: "preflight.registry-login", subject: r.registry, status: "warn", code: inPlace ? "preflight.registry-unknown-later" : "preflight.registry-unknown", params: { registry: r.registry, apps: names(appsOf(r.image)) }, ...ev });
      continue;
    }
    if (r.state !== "auth") continue;
    const apps = names(appsOf(r.image));
    if (r.teamLogin) out.push({ id: "preflight.registry-login", subject: r.registry, status: "pass", code: "preflight.registry-login-ok", params: { registry: r.registry, apps }, ...ev });
    else out.push({ id: "preflight.registry-login", subject: r.registry, status: inPlace ? "warn" : "fail", code: inPlace ? "preflight.registry-login-later" : "preflight.registry-login-needed", params: { registry: r.registry, apps }, ...ev });
  }
  return out;
}

/** The gate check id of "this server's own items changed": accepted in the PREFLIGHT approval, it re-binds the run to the new plan. */
export const SCOPE_CHANGED_ID = "preflight.scope-changed";

const ev = { evidence: "hub-verified" as const };

/**
 * R4/C18: the source version against the range the run is validated for. Too old blocks (nothing is known to work there);
 * newer than the newest tested warns and the operator can accept it; a version the source did not report is a warning (the
 * hub verified it could not read one), never a pass. Dokploy has no range: no check.
 */
function sourceVersionChecks(run: RunSnapshot, obs: PreflightObs): GateCheck[] {
  if (obs.sourceVersion === undefined) return [];
  const version = obs.sourceVersion;
  const verdict = classifySourceVersion(run.sourceKind, version);
  const range = SOURCE_VERSION_SUPPORT[run.sourceKind];
  if (verdict === "unchecked" || !range) return [];
  const id = "preflight.source-version";
  if (verdict === "supported") return [{ id, status: "pass", code: "preflight.source-version-ok", params: { version: version ?? "" }, evidence: "source-api-reported" }];
  if (verdict === "newer") return [{ id, status: "fail", code: "preflight.source-version-newer", params: { version: version ?? "", tested: range.maxTested }, ackable: true, evidence: "source-api-reported" }];
  if (verdict === "too-old") return [{ id, status: "fail", code: "preflight.source-version-too-old", params: { version: version ?? "", min: range.min }, evidence: "source-api-reported" }];
  return [{ id, status: "warn", code: "preflight.source-version-unknown", params: { tested: range.maxTested }, ...ev }];
}

/** Names of up to ten items, for a check's params. */
const names = (xs: readonly string[]): string[] => xs.slice(0, 10);

/**
 * The grup-7 safety checks over the plan: the source health baseline (R28/R52), unpinned images (R11), workers that stay
 * stopped until after the cutover (R26/C13) and what the builds cost inside the downtime window (R27/C5).
 */
function safetyChecks(run: RunSnapshot, obs: PreflightObs, plan: ImportPlanResponse): GateCheck[] {
  const out: GateCheck[] = [];
  const items = includedItems(plan, run);
  const hints = obs.hints ?? [];
  const nameOf = new Map(items.map((i) => [i.itemRef, i.name]));

  // R28/R52: how the source was doing before anything changed
  if (obs.baseline?.state === "unavailable") out.push({ id: "preflight.baseline", status: "warn", code: "preflight.baseline-unavailable", ...ev });
  else if (obs.baseline?.state === "captured") {
    const entries = obs.baseline.baseline.entries;
    const degraded = entries.filter((e) => isDegradedAtSource(e) && nameOf.has(baselineItemRef(e)));
    out.push({ id: "preflight.baseline", status: "pass", code: "preflight.baseline-captured", params: { resources: entries.length, unhealthy: degraded.length }, evidence: "source-api-reported" });
    if (degraded.length) {
      out.push({ id: "preflight.source-unhealthy", status: "warn", code: "preflight.source-unhealthy", params: { count: degraded.length, items: names(degraded.map((e) => nameOf.get(baselineItemRef(e)) ?? e.ref)) }, evidence: "source-api-reported" });
    }
  }

  // R11: a floating image is whatever the registry serves today, not what the source runs. An in-place takeover runs the image Coolify
  // runs (by its id, never a tag), so there is nothing to pin and nothing to approve: it says so once.
  const floating = floatingImages(items, run.applyInput, hints, plan.preflight?.services);
  if (floating.length && isInPlaceRun(run)) {
    // a takeover keeps the image id Coolify runs (the exact image, adopted as it is): nothing is pulled, so there is nothing to pin or accept
    out.push({ id: "preflight.images", status: "pass", code: "preflight.images-kept-exact", params: { count: items.filter((i) => i.kind === "app" || i.kind === "service").length }, ...ev });
  } else if (floating.length) {
    const open = floating.filter((f) => !f.pinned);
    out.push(
      open.length
        ? { id: "preflight.images", status: "fail", code: "preflight.images-unpinned", params: { count: open.length, items: names(open.map((f) => (f.member ? `${f.name}/${f.member}` : f.name))), ...imageParams(open) }, ackable: true, ...ev }
        : { id: "preflight.images", status: "pass", code: "preflight.images-pinned", params: { count: floating.length }, ...ev },
    );
  }

  // nothing is held, marked or built inside a window when the machine is taken over in place: the worker and build checks do not apply
  if (run.inPlace === true) return out;

  // R26/C13: workers
  const policy = resolveOwnerInput(run.inputs, "workerPolicy") ?? "hold-dark";
  const cands = items.filter((i) => i.kind === "app").map((i) => ({ itemRef: i.itemRef, kind: i.kind, domain: domainOf(i) }));
  const marks = workerMarks(hints);
  const workers = cands.filter((cd) => isWorker(cd, run.applyInput, marks));
  if (workers.length) {
    const code = policy === "hold-dark" ? "preflight.workers-held" : policy === "exclude" ? "preflight.workers-excluded" : "preflight.workers-start-dark";
    out.push({ id: "preflight.workers", status: policy === "start-dark" ? "warn" : "pass", code, params: { count: workers.length, items: names(workers.map((w) => nameOf.get(w.itemRef) ?? w.itemRef)), workers: workers.slice(0, 200).map((w) => (nameOf.get(w.itemRef) ?? w.itemRef).slice(0, 300)), policy }, ...ev });
  }

  // a `job-runner` mark on an app that serves a domain cannot hold it (a cutover host must run dark): refuse until the mark goes
  const conflicts = markConflicts(cands, marks);
  if (conflicts.length) {
    out.push({ id: "preflight.job-runner-domain", status: "fail", code: "preflight.job-runner-has-domain", params: { count: conflicts.length, items: names(conflicts.map((w) => nameOf.get(w.itemRef) ?? w.itemRef)) }, ...ev });
  }

  // a mark is looked up by exact item ref: one that names no app of the plan is ignored, and the real worker would start dark
  const unmatched = unmatchedMarks(items.map((i) => ({ itemRef: i.itemRef, kind: i.kind })), marks);
  if (unmatched.length) {
    out.push({ id: "preflight.worker-mark-unmatched", status: "fail", code: "preflight.worker-mark-unmatched", params: { count: unmatched.length, items: names(unmatched) }, ...ev });
  }

  // R27/C5: the builds that remain inside the downtime window
  const held = workerSets(cands, run.applyInput, marks, policy);
  const gitApps = items.filter((i) => i.kind === "app" && i.proposed.source === "GIT" && !held.held.has(i.itemRef) && !held.excluded.has(i.itemRef));
  const apps = items.filter((i) => i.kind === "app" && !held.held.has(i.itemRef) && !held.excluded.has(i.itemRef));
  if (gitApps.length) {
    const early = run.options.deployWaves === "earlyBuild";
    const w = deployWindow({ builds: early ? 0 : gitApps.length, starts: apps.length, concurrency: deployConcurrencyOf(run.options), targets: new Set([run.targetServerId, ...Object.values(run.serverMap)]).size });
    out.push({
      id: "preflight.deploy-window",
      status: early ? "pass" : "warn",
      code: early ? "preflight.deploy-window-early" : "preflight.deploy-window-inside",
      params: { builds: gitApps.length, minutes: Math.ceil(w.totalSec / 60) },
      ...ev,
    });
  }
  return out;
}

/** The primary host of an app item: `null` = none, `undefined` = the item does not say (never read as "none"). */
const domainOf = (i: { proposed: Record<string, unknown> }): string | null | undefined => (!("domain" in i.proposed) ? undefined : typeof i.proposed.domain === "string" && i.proposed.domain ? i.proposed.domain : null);

/** The run's included items counted per source server ref (`""` for an item whose source server the source did not say). */
function itemsPerHost(items: ImportPlanResponse["items"]): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of items) out.set(serverRefOfItemRef(i.itemRef) ?? "", (out.get(serverRefOfItemRef(i.itemRef) ?? "") ?? 0) + 1);
  return out;
}

/**
 * The source servers by name for the panel, which must show a host by its name and not by its uuid: two parallel lists (`refs[i]` is
 * called `names[i]`; an unnamed server has an empty name). The names are the source's own text, so they ride as params, never in a sentence.
 */
function hostNames(hosts: ReadonlyArray<{ ref: string; name?: string }>): { refs: string[]; names: string[] } {
  const list = hosts.slice(0, 200);
  return { refs: list.map((h) => h.ref.slice(0, 300)), names: list.map((h) => (h.name ?? "").slice(0, 300)) };
}

/**
 * R5: what the source says about its own servers, before any step: the control-plane box (it goes last, R67/R70), hosts whose
 * reachability flaps, hosts on a very new OS release and hosts the run puts nothing on. Warnings only: a run may well move
 * from a flaky host, it should just not be a surprise.
 */
export function hostChecks(plan: ImportPlanResponse, items: ImportPlanResponse["items"]): GateCheck[] {
  const hosts = plan.preflight?.hosts;
  if (!hosts || hosts.length === 0) return [];
  const cls = classifyHosts(hosts, itemsPerHost(items));
  const out: GateCheck[] = [{ id: "preflight.hosts", status: "pass", code: "preflight.hosts-classified", params: { hosts: hosts.length, empty: cls.empty.length, osReported: cls.osReported, ...hostNames(hosts) }, evidence: "source-api-reported" }];
  for (const h of cls.controlPlane) {
    out.push({
      id: "preflight.host-control-plane",
      status: h.items > 0 ? "warn" : "pass",
      code: h.items > 0 ? "preflight.host-control-plane-moves" : "preflight.host-control-plane",
      params: { host: h.name, items: h.items },
      subject: h.name,
      evidence: "source-api-reported",
    });
  }
  if (cls.flaky.length) out.push({ id: "preflight.host-flaky", status: "warn", code: "preflight.host-flaky", params: { count: cls.flaky.length, items: names(cls.flaky.map((h) => `${h.name} (${h.count})`)) }, evidence: "source-api-reported" });
  if (cls.newOs.length) out.push({ id: "preflight.host-os-new", status: "warn", code: "preflight.host-os-new", params: { count: cls.newOs.length, items: names(cls.newOs.map((h) => `${h.name}: ${h.os}`)), tested: testedOsLabel() }, evidence: "source-api-reported" });
  if (cls.osUnknown.length) out.push({ id: "preflight.host-os-unknown", status: "warn", code: "preflight.host-os-unknown", params: { count: cls.osUnknown.length, items: names(cls.osUnknown) }, evidence: "source-api-reported" });
  if (cls.empty.length) out.push({ id: "preflight.host-empty", status: "pass", code: "preflight.host-empty", params: { count: cls.empty.length, items: names(cls.empty) }, evidence: "source-api-reported" });
  return out;
}

/**
 * R7: readiness of EVERY target server of the run (the default and each server of the `serverMap`), not just the first: the free
 * disk, the OS release and, for a server that receives databases, whether they can be backed up (the capability, and a destination
 * to send backups to). The default server's agent, capabilities and proxy are checked above; DEPLOY_DARK checks every agent. One check per target and fact, so an approval can accept one server's shortfall without
 * accepting another's. A fact the port cannot give (`undefined`) is not checked; one the port tried and could not read is said so.
 */
export function targetChecks(run: RunSnapshot, obs: PreflightObs, items: ImportPlanResponse["items"]): GateCheck[] {
  const out: GateCheck[] = [];
  const ids = targetServerIdsOf(run);
  const dbsOn = new Map<string, string[]>();
  for (const i of items) if (i.kind === "database") {
    const sid = targetServerFor(run, serverRefOfItemRef(i.itemRef));
    dbsOn.set(sid, [...(dbsOn.get(sid) ?? []), i.name]);
  }
  for (const sid of ids) {
    const isDefault = sid === run.targetServerId;
    const facts = isDefault ? obs.target : (obs.extraTargets?.find((t) => t.serverId === sid)?.facts ?? null);
    const known = isDefault || obs.extraTargets?.some((t) => t.serverId === sid);
    if (!known && !isDefault) continue; // a caller that did not look at the other targets (the pure list says nothing about them)
    if (!facts) {
      if (!isDefault) out.push({ id: `preflight.target.${sid}`, status: "unknown", code: "preflight.target-unreadable", ...ev });
      continue;
    }
    const subject = facts.serverName || sid;
    // an in-place takeover copies and builds nothing: free disk and a backup destination are not needed to move, so neither is asked
    const copies = run.inPlace !== true;
    if (copies && facts.disk !== undefined) {
      const d = facts.disk;
      if (d === null || d.ageSec > DISK_READING_MAX_AGE_SEC) out.push({ id: `preflight.disk.${sid}`, status: "warn", code: "preflight.disk-unknown", subject, ...ev });
      else if (lowDisk(d)) out.push({ id: `preflight.disk.${sid}`, status: "fail", code: "preflight.disk-low", params: { server: subject, freeGib: gib(d.freeBytes), totalGib: gib(d.totalBytes), minGib: gib(TARGET_MIN_FREE_BYTES) }, subject, ackable: true, ...ev });
      else out.push({ id: `preflight.disk.${sid}`, status: "pass", code: "preflight.disk-ok", params: { server: subject, freeGib: gib(d.freeBytes), totalGib: gib(d.totalBytes) }, subject, ...ev });
    }
    const release = parseOsRelease(facts.os, facts.osVersion);
    if (release && isNewerThanTested(release)) out.push({ id: `preflight.target-os.${sid}`, status: "warn", code: "preflight.target-os-new", params: { server: subject, os: osLabel(release), tested: testedOsLabel() }, subject, ...ev });
    const dbs = dbsOn.get(sid) ?? [];
    if (copies && dbs.length) {
      if (!facts.capabilities.includes("backup")) {
        out.push({ id: `preflight.backup-capability.${sid}`, status: "fail", code: "preflight.backup-capability-missing", params: { server: subject, count: dbs.length, items: names(dbs) }, subject, ackable: true, ...ev });
      } else if (facts.backupDestinations === null) {
        out.push({ id: `preflight.backup-destination.${sid}`, status: "warn", code: "preflight.backup-destination-unknown", params: { server: subject, count: dbs.length }, subject, ...ev });
      } else if (facts.backupDestinations !== undefined) {
        out.push(
          facts.backupDestinations > 0
            ? { id: `preflight.backup-destination.${sid}`, status: "pass", code: "preflight.backup-destination-ok", params: { server: subject, count: dbs.length, destinations: facts.backupDestinations }, subject, ...ev }
            : { id: `preflight.backup-destination.${sid}`, status: "warn", code: "preflight.backup-destination-missing", params: { server: subject, count: dbs.length, items: names(dbs) }, subject, ...ev },
        );
      }
    }
  }
  return out;
}

/**
 * What of an open ackable check an approval is bound to. A live reading (the free disk of a host that is still writing) is shown
 * to the operator but is not what they accept: binding it would void a given approval whenever the number moves by a rounding step
 * between the render, the click and the next tick. The shortfall itself (the check, its status, the server and the threshold) is
 * what is bound.
 */
export function bindingParams(c: GateCheck): unknown {
  if (c.code === "preflight.disk-low" && c.params) {
    const { freeGib: _free, totalGib: _total, ...stable } = c.params as Record<string, unknown>;
    return stable;
  }
  return c.params ?? null;
}

/**
 * Is the plan still the one the run was made for? The fleet-wide hash first; for a scoped run whose fleet hash moved, its own items: the
 * same items are re-bound (a change on another server), changed items wait for the owner's acceptance (named, so the owner sees what),
 * and a scope that no longer resolves (its server is gone from the source) cannot be accepted.
 */
function planFreshCheck(run: RunSnapshot, plan: ImportPlanResponse, rebind: PreflightObs["rebind"]): GateCheck {
  if (plan.planHash === run.planHash) return { id: "preflight.plan-fresh", status: "pass", code: "preflight.plan-fresh", ...ev };
  if (!rebind || rebind.drift.unresolvable) return { id: "preflight.plan-fresh", status: "fail", code: "preflight.plan-changed", ...ev };
  if (driftEmpty(rebind.drift)) return { id: "preflight.plan-fresh", status: "pass", code: "preflight.plan-rebound", ...ev };
  const d = rebind.drift;
  return {
    id: SCOPE_CHANGED_ID,
    status: "fail",
    code: "preflight.scope-changed",
    params: { added: d.added.length, removed: d.removed.length, changed: d.changed.length, items: [...d.changed, ...d.added, ...d.removed].slice(0, 10) },
    ackable: true,
    ...ev,
  };
}

/** The pure check list (no I/O): shared by the gate, the approval binding and the dry-run projection. */
export function preflightChecks(frozen: RunSnapshot, obs: PreflightObs): GateCheck[] {
  // a run about to be re-bound is judged with the apply input it is re-bound to (the items elsewhere left out on the live plan)
  const run: RunSnapshot = obs.rebind && obs.plan ? { ...frozen, planHash: obs.plan.planHash, applyInput: obs.rebind.applyInput } : frozen;
  const c: GateCheck[] = [];
  if (obs.session !== "active") {
    c.push({ id: "preflight.session", status: "fail", code: "preflight.session-expired", ...ev });
    return c;
  }
  if (!obs.plan) {
    c.push({ id: "preflight.plan", status: "fail", code: "preflight.plan-unavailable", ...(obs.planError ? { params: { reason: obs.planError } } : {}), ...ev });
    return c;
  }
  const items = includedItems(obs.plan, run);
  // every check below reads the run's own items and the plan's rows narrowed to them, never the whole fleet the source plan covers
  const plan: ImportPlanResponse = { ...obs.plan, preflight: scopedPreflight(obs.plan, items) };
  const inPlace = run.inPlace === true;
  c.push(planFreshCheck(frozen, plan, obs.rebind));
  c.push({
    id: "preflight.plan",
    status: "pass",
    code: "preflight.plan-summary",
    params: { apps: items.filter((i) => i.kind === "app").length, databases: items.filter((i) => i.kind === "database").length, services: items.filter((i) => i.kind === "service").length, volumes: items.filter((i) => i.kind === "volume").length },
    ...ev,
  });

  c.push(...sourceVersionChecks(run, obs));

  // a real run on an agent session imports with the owner's consent for secret values; without it nothing can be applied
  if (obs.consent === "missing" && !run.dryRun) c.push({ id: "preflight.consent", status: "fail", code: "preflight.consent-required", ...ev });

  // plan blockers: an ackable approval accepts "the importer skips these items"
  for (const [code, names] of unackedBlockers(plan, run)) {
    c.push({ id: `preflight.blocker.${code}`, status: "fail", code: "preflight.plan-blocker", params: { risk: code, count: names.length, items: names.slice(0, 10) }, ackable: true, ...ev });
  }

  // R34: single files the source keeps as text are not carried; the owner adds them to the Tugra app (or says they are not needed)
  const fileApps = items.filter((i) => i.kind === "app" && i.risks.some((r) => r.code === APP_FILE_MOUNT_RISK)).map((i) => i.name);
  if (fileApps.length && !inPlace) c.push({ id: "preflight.file-mounts", status: "fail", code: "preflight.file-mounts-not-carried", params: { count: fileApps.length, items: names(fileApps) }, ackable: true, ...ev });

  // mapping
  if (obs.storedMappingBlocks) c.push({ id: "preflight.mapping-required", status: "fail", code: "preflight.mapping-required", ...ev });
  if (obs.mapping) {
    if (obs.mapping.hashChanged) c.push({ id: "preflight.mapping-changed", status: "fail", code: "preflight.mapping-changed", ...ev });
    if (obs.mapping.orphans > 0) c.push({ id: "preflight.mapping-orphans", status: "fail", code: "preflight.mapping-orphans", params: { count: obs.mapping.orphans }, ...ev });
    for (const code of obs.mapping.errors) c.push({ id: `preflight.mapping-conflict.${code}`, status: "fail", code: "preflight.mapping-conflict", params: { conflict: code }, ...ev });
    // an acceptance the owner can give from the run page: it is recorded into the run's mapping acks (see `act`)
    for (const u of obs.mapping.unacked) c.push({ id: mappingAckId(u), status: "fail", code: MAPPING_ACK_CODE[u.code] ?? "preflight.mapping-unacked", params: { conflict: u.code, ...u.params }, ackable: true, ...ev });
  }

  // data movement the run cannot do by itself
  const pf = plan.preflight;
  const blockedDbs = pf?.databases.filter((d) => d.dataPlane === "blocked") ?? [];
  const manualDbs = pf?.databases.filter((d) => d.dataPlane === "manual") ?? [];
  if (blockedDbs.length) c.push({ id: "preflight.db-blocked", status: "warn", code: "preflight.db-blocked", params: { count: blockedDbs.length, items: blockedDbs.map((d) => d.name).slice(0, 10) }, ...ev });
  if (manualDbs.length && !inPlace) c.push({ id: "preflight.db-manual", status: "warn", code: "preflight.db-manual", params: { count: manualDbs.length, items: manualDbs.map((d) => d.name).slice(0, 10) }, ...ev });
  const skippedServices = pf?.services.filter((s) => s.verdict === "skipped") ?? [];
  if (skippedServices.length) c.push({ id: "preflight.services-skipped", status: "warn", code: "preflight.services-skipped", params: { count: skippedServices.length, items: skippedServices.map((s) => s.name).slice(0, 10) }, ...ev });
  const objectStores = pf?.services.filter((s) => s.objectStore) ?? [];
  if (objectStores.length && !inPlace) c.push({ id: "preflight.object-store", status: "warn", code: "preflight.object-store", params: { count: objectStores.length }, ...ev });
  const manualVolumes = pf?.volumes?.filter((v) => v.dataPlane === "manual" || v.dataPlane === "manual-large") ?? [];
  if (manualVolumes.length && !inPlace) c.push({ id: "preflight.volumes-manual", status: "warn", code: "preflight.volumes-manual", params: { count: manualVolumes.length }, ...ev });
  // host-path binds of apps AND of services (a MinIO data directory): each needs the same acknowledgement
  const bindCount = (pf?.volumes?.filter((v) => v.type === "bind").length ?? 0) + (pf?.services.reduce((n, sv) => n + (sv.volumes?.filter((v) => v.origin === "host-bind").length ?? 0), 0) ?? 0);
  if (bindCount > 0 && !inPlace) {
    const allow = resolveOwnerInput(run.inputs, "allowBind");
    c.push({
      id: "preflight.bind-mounts",
      status: allow === true ? "pass" : "warn",
      code: allow === true ? "preflight.bind-mounts-allowed" : "preflight.bind-mounts-refused",
      params: { count: bindCount },
      ...(allow === true ? {} : { ownerInput: "allowBind" as const }),
      ...ev,
    });
  }
  const generated = pf?.cutover?.generatedHosts ?? [];
  if (generated.length && !inPlace) c.push({ id: "preflight.generated-hosts", status: "warn", code: "preflight.generated-hosts", params: { count: generated.length }, ...ev });

  c.push(...safetyChecks(run, obs, plan));
  c.push(...registryChecks(run, obs, plan));
  c.push(...dbUserChecks(run, obs, plan));
  // R2/C6: the docker-vs-API inventory cross-check, as a warning only (DATA_SEED stays the gate that blocks on it)
  if (!inPlace) c.push(...preflightCrossCheck(run, plan, obs.hosts, items));
  c.push(...hostChecks(plan, items));

  // live service probe (owner question 7)
  const hasServices = items.some((i) => i.kind === "service");
  if (hasServices && !inPlace) {
    const consent = resolveOwnerInput(run.inputs, "allowLiveShapeProbe") === true;
    if (!consent) c.push({ id: "preflight.live-probe", status: "pass", code: "preflight.live-probe-off", ownerInput: "allowLiveShapeProbe", ...ev });
    else if (obs.services) {
      const unreadable = obs.services.filter((s) => !s.env.secretsAvailable && s.verdict !== "skipped");
      c.push(
        unreadable.length
          ? { id: "preflight.live-probe", status: "warn", code: "preflight.services-unreadable", params: { count: unreadable.length, items: unreadable.map((s) => s.name).slice(0, 10) }, ...ev }
          : { id: "preflight.live-probe", status: "pass", code: "preflight.live-probe-ok", params: { count: obs.services.length }, ...ev },
      );
    }
  }

  // target readiness
  const t = obs.target;
  if (!t) {
    c.push({ id: "preflight.target", status: "unknown", code: "preflight.target-unreadable", ...ev });
    c.push(...targetChecks(run, obs, items));
    c.push(...inPlaceNotes(run, items));
    return c;
  }
  c.push({ id: "preflight.agent", status: t.agentOnline ? "pass" : "fail", code: t.agentOnline ? "preflight.agent-online" : "preflight.agent-offline", ...ev });
  const missing = CAPS_NEEDED.filter((k) => !t.capabilities.includes(k));
  if (missing.length) c.push({ id: "preflight.capabilities", status: "fail", code: "preflight.capability-missing", params: { capabilities: [...missing] }, ...ev });
  const email = run.inputs.acmeEmail;
  const answered = !!email && email.value !== "unknown";
  // an answered address must be a REAL one (not example/test/localhost): TLS_PREISSUE and CUTOVER refuse a placeholder
  const answeredOk = answered && isRealAcmeEmail(String(email!.value));
  c.push(
    answeredOk
      ? { id: "preflight.acme-email", status: "pass", code: "preflight.acme-email-input", ...ev }
      : t.acmeEmailOk
        ? { id: "preflight.acme-email", status: "pass", code: "preflight.acme-email-ok", ...ev }
        : { id: "preflight.acme-email", status: "warn", code: answered ? "preflight.acme-email-invalid" : "preflight.acme-email-missing", ownerInput: "acmeEmail", ...ev },
  );
  if (run.topology === "two-box" && t.proxyBind !== "public") c.push({ id: "preflight.proxy-bind", status: "warn", code: "preflight.proxy-not-public", params: { bind: t.proxyBind ?? "unknown" }, ...ev });
  // swap-proxy turns the target's proxy dark (bind none) behind Coolify's: an app there locked to Cloudflare would refuse every visitor. A failed read
  // refuses as well (the run cannot tell); the owner turns the lock off first.
  if (run.topology === "swap-proxy" && t.cloudflareLocked !== undefined && (t.cloudflareLocked === null || t.cloudflareLocked.length > 0)) {
    c.push({ id: "preflight.cloudflare-lock", status: "fail", code: t.cloudflareLocked === null ? "preflight.cloudflare-lock-unreadable" : "preflight.cloudflare-lock", params: { apps: (t.cloudflareLocked ?? []).slice(0, 10), count: t.cloudflareLocked?.length ?? 0 }, ...ev });
  }
  if (!t.dnsCredential) {
    // an in-place takeover keeps every address and writes no DNS: there is nothing to do by hand
    if (!inPlace) c.push({ id: "preflight.dns", status: "warn", code: "preflight.dns-manual", ...ev });
  } else {
    const noZone = t.zones.filter((z) => !z.lookupFailed && !z.zone).map((z) => z.host);
    const failed = t.zones.filter((z) => z.lookupFailed).map((z) => z.host);
    if (!inPlace) c.push({ id: "preflight.dns", status: "pass", code: "preflight.dns-credential", params: { hosts: t.zones.length }, ...ev });
    if (noZone.length && !inPlace) c.push({ id: "preflight.dns-zone", status: "warn", code: "preflight.dns-zone-missing", params: { count: noZone.length, hosts: noZone.slice(0, 10) }, ...ev });
    if (failed.length && !inPlace) c.push({ id: "preflight.dns-lookup", status: "warn", code: "preflight.dns-lookup-failed", params: { count: failed.length, hosts: failed.slice(0, 10) }, ...ev });
    const risky = [...new Set(t.zones.filter((z) => z.sslMode === "flexible" || z.sslMode === "off").map((z) => `${z.zone}:${z.sslMode}`))];
    if (risky.length) c.push({ id: "preflight.cf-ssl-mode", status: "fail", code: "preflight.cf-ssl-mode", params: { zones: risky.slice(0, 10) }, ackable: true, ...ev });
  }
  c.push(...targetChecks(run, obs, items));
  c.push(...inPlaceNotes(run, items));
  return c;
}

/**
 * What an in-place takeover says in place of the copy checks it does not make: ONE plain line, never a question. Backups are not part of
 * the move itself, so the databases that will need one are named by count, to be set up in Tugra once they are taken over.
 */
function inPlaceNotes(run: RunSnapshot, items: ImportPlanResponse["items"]): GateCheck[] {
  if (run.inPlace !== true) return [];
  const dbs = items.filter((i) => i.kind === "database").length;
  return dbs > 0 ? [{ id: "preflight.backups", status: "pass", code: "preflight.backups-after-move", params: { count: dbs }, ...ev }] : [];
}

/** The conflicts that still wait for an acceptance, one per key, in a stable order. Only names and counts go in the params. */
function unackedOf(res: ResolvedMapping): UnackedMapping[] {
  const seen = new Map<string, UnackedMapping>();
  for (const x of res.conflicts) {
    const ackKey = x.ackKey ?? x.code;
    if (!x.requiresAck || x.acked || seen.has(ackKey)) continue;
    const params: Record<string, string | number> = {};
    for (const k of ["name", "sources", "server"]) if (x.params[k] !== undefined) params[k] = x.params[k];
    seen.set(ackKey, { code: x.code, ackKey, params });
  }
  return [...seen.values()].sort((a, b) => (a.ackKey < b.ackKey ? -1 : a.ackKey > b.ackKey ? 1 : 0));
}

@Injectable()
export class PreflightStep implements StepHandler<PreflightObs>, OnModuleInit {
  readonly key = "PREFLIGHT" as const;
  readonly kind = "auto" as const;
  readonly rollback = "FREE" as const;
  private readonly targets = new Memo<TargetFacts>(MEMO_MS);
  private readonly mappings = new Memo<ResolvedMapping | null>(MEMO_MS);
  private readonly storedMappings = new Memo<boolean>(MEMO_MS);
  private readonly probes = new Memo<ServicePreview[]>(MEMO_MS);
  private readonly versions = new Memo<string | null>(MEMO_MS);
  private readonly baselines = new Memo<SourceBaseline | null>(MEMO_MS);
  private readonly pulls = new Memo<RegistryPull[]>(MEMO_MS);
  private readonly dbUsers = new Memo<OutsideConsumer[] | null>(MEMO_MS);
  /** `runId|version` already written this process: a second observe of the same tick (or a stale snapshot) never re-emits. */
  private readonly versionWritten = new Set<string>();
  /** `runId|project|ops` whose sibling-project note was written this process. */
  private readonly siblingWritten = new Set<string>();
  /** `runId|planHash` this process already re-bound the run to. */
  private readonly rebindWritten = new Set<string>();

  constructor(
    @Inject(STEP_HANDLERS) private readonly registry: StepHandlerRegistry,
    @Inject(IMPORT_STEPS_PORT) private readonly port: ImportStepsPort,
    @Optional() @Inject(RUN_HINTS) private readonly hintStore?: RunHintStore,
    @Optional() @Inject(HOST_REPORT_PORT) private readonly reports?: HostReportPort,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  applicable(): boolean {
    return true;
  }

  async observe(ctx: StepContext): Promise<PreflightObs> {
    const run = ctx.run;
    const userId = ctx.actor.userId;
    const bypass = !isPassive(ctx);
    const now = () => ctx.now().getTime();
    const session = await this.port.sessionState(userId, run.sessionId);
    const empty: PreflightObs = { session, plan: null, planError: null, target: null, mapping: null, storedMappingBlocks: false, services: null, sourceVersion: run.sourceVersion };
    if (session !== "active" || !run.sessionId) return empty;

    let plan: ImportPlanResponse;
    try {
      plan = await this.port.plan(userId, { sessionId: run.sessionId, sourceKind: run.sourceKind, ...(run.applyInput.dbDataModes ? { dbDataModes: run.applyInput.dbDataModes } : {}) });
    } catch (e) {
      return { ...empty, planError: failureOf(e, "preflight.plan").code };
    }
    const rebound = await this.rebindOf(ctx, plan, bypass);
    const rebind = rebound?.rebind;
    const eff: RunSnapshot = rebind ? { ...run, planHash: plan.planHash, applyInput: rebind.applyInput } : run;
    // only this run's own apps' domains are looked up in DNS (an in-place takeover writes no DNS but still needs each zone's SSL mode for the new certificates)
    const included = includedItems(plan, eff);
    const hosts = included.filter((i) => i.kind === "app").map((i) => i.proposed.domain).filter((d): d is string => typeof d === "string" && d.length > 0);

    const target = await this.targets
      .get(`${run.id}|${run.targetServerId}`, bypass, now, () => this.port.target(userId, { serverId: run.targetServerId, ...(run.options.dnsCredentialId ? { dnsCredentialId: run.options.dnsCredentialId } : {}), hosts }))
      .catch(() => null);

    const extraTargets = await this.extraTargetsOf(ctx, bypass);

    let mapping: PreflightObs["mapping"] = null;
    let storedMappingBlocks = false;
    const a = eff.applyInput;
    if (a.mapping && a.mappingHash) {
      const mapping0 = a.mapping;
      const fetchMapping = () =>
        this.mappings
          .get(run.id, bypass, now, () =>
            this.port.resolveMapping(userId, {
              sessionId: run.sessionId!,
              sourceKind: run.sourceKind,
              planHash: run.planHash,
              targetServerId: run.targetServerId,
              ...(a.environmentId ? { environmentId: a.environmentId } : {}),
              ...(a.reconcile !== undefined ? { reconcile: a.reconcile } : {}),
              ...(a.dbDataModes ? { dbDataModes: a.dbDataModes } : {}),
              ...(a.acks ? { acks: a.acks } : {}),
              // placement binds the mappingHash: resolve with the map IMPORT will apply with, or the two hashes never agree
              ...(Object.keys(run.serverMap ?? {}).length > 0 ? { serverMap: run.serverMap } : {}),
              mapping: mapping0,
            }),
          )
          .catch(() => null);
      const res = rebound ? rebound.res : await fetchMapping();
      if (res) {
        await this.noteSiblings(ctx, res);
        mapping = {
          hashChanged: res.mappingHash !== a.mappingHash,
          orphans: res.orphans.length,
          errors: [...new Set(res.conflicts.filter((x) => x.level === "error" && x.code !== "key.orphan").map((x) => x.code))].slice(0, 20),
          unacked: unackedOf(res).slice(0, 20),
          ...(res.projects.some((p) => p.siblingOps?.length) ? { siblings: res.projects.filter((p) => p.siblingOps?.length).map((p) => ({ project: p.name, ops: p.siblingOps! })) } : {}),
        };
      }
    } else if (!a.ignoreStoredMapping) {
      storedMappingBlocks = await this.storedMappings.get(run.id, bypass, now, () => this.port.storedMappingExists(userId, run.sessionId!)).catch(() => false);
    }

    let services: ServicePreview[] | null = null;
    if (run.inPlace !== true && included.some((i) => i.kind === "service") && resolveOwnerInput(run.inputs, "allowLiveShapeProbe") === true) {
      services = await this.probes
        .get(run.id, bypass, now, () => this.port.previewServices(userId, { sessionId: run.sessionId!, sourceKind: run.sourceKind, ...(a.serviceChoices ? { choices: a.serviceChoices } : {}) }))
        .catch(() => null);
    }
    const sourceVersion = await this.sourceVersionOf(ctx, bypass);
    const baseline = await this.baselineOf(ctx, bypass);
    const hints = this.hintStore ? await this.hintStore.list(run.id, run.promotedFromId).catch(() => []) : [];
    const hostView = this.reports ? await loadHostView(this.reports, run.id).catch(() => emptyHostView()) : undefined;
    const consent = await this.consentOf(ctx);
    const images = [...new Set(included.filter((i) => i.kind === "app" && i.proposed.source === "IMAGE").map((i) => i.proposed.image).filter((x): x is string => typeof x === "string" && x.length > 0))].sort();
    const registries =
      this.port.registryPullCheck && images.length
        ? await this.pulls.get(`${run.id}|${run.targetServerId}|${images.join(",")}`, bypass, now, () => this.port.registryPullCheck!(userId, { serverId: run.targetServerId, teamId: run.teamId, images })).catch(() => undefined)
        : undefined;
    // in place: who else on the box uses a database this move takes over (the move's own containers carry their uuids in their names)
    const movedDbs = included.filter((i) => i.kind === "database").map((i) => uuidOf(i.itemRef));
    const dbUsers =
      isInPlaceRun(run) && this.port.outsideConsumers && movedDbs.length
        ? await this.dbUsers
            .get(`${run.id}|${run.targetServerId}`, bypass, now, () => this.port.outsideConsumers!(userId, { serverId: run.targetServerId, dbUuids: movedDbs, movedUuids: included.map((i) => uuidOf(i.itemRef)) }))
            .catch(() => null)
        : undefined;
    return { session, plan, planError: null, target, mapping, storedMappingBlocks, services, sourceVersion, ...(baseline ? { baseline } : {}), hints, ...(hostView ? { hosts: hostView } : {}), ...(extraTargets.length ? { extraTargets } : {}), ...(consent ? { consent } : {}), ...(registries ? { registries } : {}), ...(dbUsers !== undefined ? { dbUsers } : {}), ...(rebind ? { rebind } : {}) };
  }

  /**
   * A scoped run whose fleet-wide plan hash moved (a deploy, a new app or a deleted one on another server; a renewed session without the
   * consent yet): the apply input it would be re-bound to on the live plan, and how its own items differ. With no difference the run is
   * re-bound now (event `preflight.plan-rebound`); otherwise the gate names the difference and the owner's acceptance re-binds it (`act`).
   * Null when the hash did not move, the run has no binding, its scope no longer resolves, or the live mapping cannot be read.
   */
  private async rebindOf(ctx: StepContext, plan: ImportPlanResponse, bypass: boolean): Promise<{ rebind: NonNullable<PreflightObs["rebind"]>; res: ResolvedMapping | null } | null> {
    const run = ctx.run;
    const binding = run.scopeBinding;
    if (!binding || plan.planHash === run.planHash || !run.sessionId || run.opId !== null) return null;
    const { drift, inScope } = scopeDrift(binding, plan);
    if (!inScope) return { rebind: { drift, applyInput: run.applyInput, binding }, res: null };
    const a = run.applyInput;
    const rebased = rebasedExclusions(plan, inScope, { ...(a.mapping ? { mapping: a.mapping } : {}), ...(a.serviceChoices ? { serviceChoices: a.serviceChoices } : {}) });
    const sessionId = run.sessionId;
    const res = await this.mappings
      .get(`${run.id}|${plan.planHash}`, bypass, () => ctx.now().getTime(), () =>
        this.port.resolveMapping(ctx.actor.userId, {
          sessionId,
          sourceKind: run.sourceKind,
          planHash: plan.planHash,
          targetServerId: run.targetServerId,
          ...(a.environmentId ? { environmentId: a.environmentId } : {}),
          ...(a.reconcile !== undefined ? { reconcile: a.reconcile } : {}),
          ...(a.dbDataModes ? { dbDataModes: a.dbDataModes } : {}),
          ...(a.acks ? { acks: a.acks } : {}),
          ...(Object.keys(run.serverMap ?? {}).length > 0 ? { serverMap: run.serverMap } : {}),
          mapping: rebased.mapping,
        }),
      )
      .catch(() => null);
    if (!res) return null;
    const { serviceChoices: _old, ...rest } = a;
    void _old;
    const applyInput: RunApplyInput = { ...rest, mapping: rebased.mapping, mappingHash: res.mappingHash, ...(rebased.serviceChoices ? { serviceChoices: rebased.serviceChoices } : {}) };
    const rebind = { drift, applyInput, binding: bindingOf(plan, binding.scope, inScope) };
    if (driftEmpty(drift)) await this.writeRebind(ctx, plan.planHash, rebind, "preflight.plan-rebound");
    return { rebind, res };
  }

  /** Re-bind the run to the live plan (once per plan hash). A read-only context (an approval lookup) refuses the write: the next real tick makes it. */
  private async writeRebind(ctx: StepContext, planHash: string, rebind: NonNullable<PreflightObs["rebind"]>, code: "preflight.plan-rebound" | "preflight.plan-accepted"): Promise<void> {
    const mark = `${ctx.run.id}|${planHash}`;
    if (this.rebindWritten.has(mark)) return;
    const a = rebind.applyInput;
    try {
      await ctx.patchRun({ planRebind: { planHash, mapping: a.mapping, mappingHash: a.mappingHash as string, ...(a.serviceChoices ? { serviceChoices: a.serviceChoices } : {}), scopeBinding: rebind.binding } });
      const d = rebind.drift;
      await ctx.emit({ level: "info", code, params: { added: d.added.length, removed: d.removed.length, changed: d.changed.length } });
      this.rebindWritten.add(mark);
    } catch (e) {
      if (e instanceof RunLeaseLostError || e instanceof RunAbortRequestedError) throw e;
    }
  }

  /**
   * A project the run merges into that earlier runs of the same source created is no conflict. Say so in the run's events, naming the
   * runs that created it, once per project and set of operations. A read-only context refuses the write: the next real tick makes it.
   */
  private async noteSiblings(ctx: StepContext, res: ResolvedMapping): Promise<void> {
    for (const p of res.projects) {
      if (!p.siblingOps?.length) continue;
      const mark = `${ctx.run.id}|${p.name}|${p.siblingOps.join(",")}`;
      if (this.siblingWritten.has(mark)) continue;
      try {
        const runs = this.port.runsOfOps ? await this.port.runsOfOps(ctx.run.teamId, p.siblingOps).catch(() => []) : [];
        await ctx.emit({ level: "info", code: "preflight.project-merged-sibling", params: { project: p.name, runs: runs.filter((r) => r !== ctx.run.id).slice(0, 20), ops: p.siblingOps.slice(0, 20) } });
        this.siblingWritten.add(mark);
      } catch (e) {
        if (e instanceof RunLeaseLostError || e instanceof RunAbortRequestedError) throw e;
      }
    }
  }

  /** Real runs only (a dry run applies nothing): does the owner's consent for secret values stand for the run's session? */
  private async consentOf(ctx: StepContext): Promise<PreflightObs["consent"]> {
    const run = ctx.run;
    if (run.dryRun || run.inPlace || !run.sessionId || !this.port.consentState) return undefined;
    try {
      const c = await this.port.consentState(ctx.actor.userId, { sessionId: run.sessionId, sourceKind: run.sourceKind });
      return c.applies ? (c.standing ? "ok" : "missing") : undefined;
    } catch {
      return undefined;
    }
  }

  /** R7: what PREFLIGHT can read of every OTHER target server of a multi-host run (an unreadable one is `facts: null`, never skipped). */
  private async extraTargetsOf(ctx: StepContext, bypass: boolean): Promise<NonNullable<PreflightObs["extraTargets"]>> {
    const run = ctx.run;
    const others = targetServerIdsOf(run).filter((id) => id !== run.targetServerId);
    const now = () => ctx.now().getTime();
    return Promise.all(
      others.map(async (serverId) => ({
        serverId,
        facts: await this.targets.get(`${run.id}|${serverId}`, bypass, now, () => this.port.target(ctx.actor.userId, { serverId, hosts: [] })).catch(() => null),
      })),
    );
  }

  /**
   * R4: the source's version, read live (memoized; a failure falls back to the one stored at create) and written to the run when
   * it changed, with the `run.source-version` event. A read-only context (an approval lookup) refuses the write: that is fine,
   * the next real tick makes it.
   */
  private async sourceVersionOf(ctx: StepContext, bypass: boolean): Promise<string | null> {
    const run = ctx.run;
    const stored = run.sourceVersion;
    if (!this.port.sourceVersion || !run.sessionId) return stored;
    const sessionId = run.sessionId;
    const live = await this.versions
      .get(run.id, bypass, () => ctx.now().getTime(), async () => (await this.port.sourceVersion!(ctx.actor.userId, { sessionId, sourceKind: run.sourceKind }))?.trim() || null)
      .catch(() => null);
    if (!live || !/^[\x21-\x7e]{1,64}$/.test(live)) return stored;
    const mark = `${run.id}|${live}`;
    if (live !== stored && !this.versionWritten.has(mark)) {
      try {
        await ctx.patchRun({ sourceVersion: live });
        const verdict = classifySourceVersion(run.sourceKind, live);
        await ctx.emit({ level: verdict === "supported" || verdict === "unchecked" ? "info" : "warn", code: "run.source-version", params: { version: live, verdict } });
        this.versionWritten.add(mark);
      } catch (e) {
        if (e instanceof RunLeaseLostError || e instanceof RunAbortRequestedError) throw e;
      }
    }
    return live;
  }

  /** R28/R52: the source health baseline, taken while PREFLIGHT is open and written to the run (the engine ignores it once FREEZE opened). */
  private async baselineOf(ctx: StepContext, bypass: boolean): Promise<PreflightObs["baseline"] | undefined> {
    const run = ctx.run;
    if (!this.port.sourceHealth || !run.sessionId) return undefined;
    const sessionId = run.sessionId;
    const baseline = await this.baselines
      .get(run.id, bypass, () => ctx.now().getTime(), async () => {
        const rows = await this.port.sourceHealth!(ctx.actor.userId, { sessionId, sourceKind: run.sourceKind });
        return rows ? buildSourceBaseline(rows, ctx.now()) : null;
      })
      .catch(() => null);
    if (!baseline) return { state: "unavailable" };
    if (run.freezeStartedAt === null && !sameBaseline(run.sourceBaseline, baseline)) {
      try {
        await ctx.patchRun({ sourceBaseline: baseline });
      } catch (e) {
        if (e instanceof RunLeaseLostError || e instanceof RunAbortRequestedError) throw e;
      }
    }
    return { state: "captured", baseline };
  }

  async dryRun(ctx: StepContext): Promise<DryRunItem[]> {
    const obs = await this.observe(ctx);
    return itemsFromChecks(preflightChecks(ctx.run, obs));
  }

  private acks(ctx: StepContext): readonly string[] {
    return ctx.approval?.acks ?? [];
  }

  preGate(ctx: StepContext, obs: PreflightObs): GateResult {
    if (obs.session !== "active") {
      return makeGate(preflightChecks(ctx.run, obs), { wait: { kind: "operator", code: SESSION_EXPIRED_CODE } });
    }
    const checks = softenAckable(applyAcks(preflightChecks(ctx.run, obs), this.acks(ctx)));
    return makeGate(checks, { wait: { kind: "operator", code: "preflight.blocked" } });
  }

  async approvalBinding(ctx: StepContext, obs: PreflightObs): Promise<ApprovalBinding | null> {
    if (obs.session !== "active" || !obs.plan) return null;
    const open = preflightChecks(ctx.run, obs).filter((c) => c.ackable === true && c.status !== "pass");
    if (!open.length) return null;
    const ids = open.map((c) => c.id).slice(0, 200);
    return {
      inputHash: hashOf(open.map((c) => [c.id, c.status, bindingParams(c)])),
      ponr: false,
      // accepting a new plan for this server changes what the run moves: the owner types the server's name
      confirm: open.some((c) => c.id === SCOPE_CHANGED_ID) ? "target-server" : "none",
      ttlSec: null,
      requiresDataRisk: false,
      ackable: ids,
      requiredAcks: open.filter((c) => c.status === "fail" || c.status === "unknown").map((c) => c.id).slice(0, 200),
      review: { items: open.length },
    };
  }

  /**
   * Read-only but for one thing: the mapping conflicts the owner accepted in the approval are written into the run's mapping acks (and the
   * mapping hash they bind), so the re-plan IMPORT makes, and every later "Check again", passes with nothing else.
   */
  async act(ctx: StepContext, obs: PreflightObs): Promise<ActResult> {
    // the owner accepted the new plan of this server: the run is re-bound to it (its added, removed or changed items with it)
    if (obs.rebind && obs.plan && !obs.rebind.drift.unresolvable && !driftEmpty(obs.rebind.drift) && this.acks(ctx).includes(SCOPE_CHANGED_ID)) {
      await this.writeRebind(ctx, obs.plan.planHash, obs.rebind, "preflight.plan-accepted");
      return { outcome: "done" };
    }
    const accepted = (obs.mapping?.unacked ?? []).filter((u) => this.acks(ctx).includes(mappingAckId(u)));
    const a = ctx.run.applyInput;
    if (accepted.length > 0 && a.mapping && a.mappingHash && ctx.run.sessionId) {
      const keys = [...new Set(accepted.map((u) => u.ackKey))].sort();
      const mapping = { ...a.mapping, acks: [...new Set([...a.mapping.acks, ...keys])].sort() };
      const res = await this.port.resolveMapping(ctx.actor.userId, {
        sessionId: ctx.run.sessionId,
        sourceKind: ctx.run.sourceKind,
        planHash: ctx.run.planHash,
        targetServerId: ctx.run.targetServerId,
        ...(a.environmentId ? { environmentId: a.environmentId } : {}),
        ...(a.reconcile !== undefined ? { reconcile: a.reconcile } : {}),
        ...(a.dbDataModes ? { dbDataModes: a.dbDataModes } : {}),
        ...(a.acks ? { acks: a.acks } : {}),
        ...(Object.keys(ctx.run.serverMap ?? {}).length > 0 ? { serverMap: ctx.run.serverMap } : {}),
        mapping,
      });
      await ctx.patchRun({ mappingAcks: { acks: keys, mappingHash: res.mappingHash } });
      await ctx.emit({ level: "info", code: "preflight.mapping-accepted", params: { count: keys.length, conflicts: [...new Set(accepted.map((u) => u.code))] } });
    }
    return { outcome: "done" };
  }

  postGate(ctx: StepContext, obs: PreflightObs): GateResult {
    if (obs.session !== "active" || !obs.plan) return makeGate(preflightChecks(ctx.run, obs));
    return makeGate(applyAcks(preflightChecks(ctx.run, obs), this.acks(ctx)));
  }

  async compensate(): Promise<CompResult> {
    return { outcome: "nothing-to-do" };
  }
}
