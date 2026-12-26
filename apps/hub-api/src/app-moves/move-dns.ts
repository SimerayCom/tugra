import type { MoveDnsLedger, MoveDnsLedgerStep, MoveDnsOutcome, MoveDnsReason, MoveDnsRecord, MoveDnsSnapRecord } from "@tugra/shared";
import { RecordChangedError, type DnsAutomationService } from "../dns/dns-automation.service";
import { nameServersMatch } from "../dns/dns-provider";
import { sanitizeText, type ProviderRec } from "../cutover/cutover.logic";
import { decideRepoint, ownershipVerdict, snapOf, type ServerAddrs } from "./move-domain-plan";

/** The slice of PrismaService the repoint reads: the Domain rows say which credential, zone and records a name was set up with. */
export interface MoveDnsDb {
  domain: {
    findMany(args: { where: { applicationId: string } }): Promise<{ hostname: string; dnsCredentialId: string | null; zoneId: string | null; recordIds?: unknown }[]>;
  };
}

/** The slice of the DNS service the repoint uses. */
export type MoveDnsApi = Pick<DnsAutomationService, "findZoneFor" | "listRecordsFor" | "applyGuarded" | "restoreGuarded" | "credentialIdsFor" | "credentialInTeam" | "zoneInfo">;

/** Where a name is delegated in public DNS (the zone whose records the internet reads). */
export interface DelegationLookup {
  delegation(host: string): Promise<{ ok: true; apex: string; ns: string[] } | { ok: false }>;
}

export interface DomainDnsResult {
  hostname: string;
  outcome: MoveDnsOutcome;
  reason?: MoveDnsReason;
  /** The records changed (repointed), or the verified records of the app's own that the owner has to change. Never a foreign record. */
  records: MoveDnsRecord[];
  proxied: boolean | null;
  detail?: string;
  /** Addresses seen at a name left for review. */
  observed?: string[];
  ledger?: MoveDnsLedger;
}

export interface RepointInput {
  appId: string;
  teamId: string;
  actorUserId: string;
  /** The names the app is configured with: the only ones ever written. */
  hosts: string[];
  /** Names the app also answers for (a redirect pair partner) but whose DNS is not shown to be the app's own: reviewed, never written. */
  aliases?: string[];
  /** Names another app also claims (its domain, extra domains, redirect pair or Domain row): reviewed, never written. */
  competing?: Set<string>;
  /** The addresses the names point at now (the old server) and must point at (the new one). */
  from: ServerAddrs;
  to: ServerAddrs;
  /** The owner asked for the DNS to be changed. Without it the provider is only read, nothing is written. */
  requested: boolean;
  direction?: "forward" | "reverse";
  /** The provider's records at each name when the move started: the evidence that a record serves this app (see ownershipVerdict). */
  snapshots?: Map<string, MoveDnsSnapRecord[]>;
  /** The ledgers a previous pass stored (a restart in the middle of a write): reconciled by record id before anything new is planned. */
  ledgers?: Map<string, MoveDnsLedger>;
  /** Called with the exact zone and the before/after ledger BEFORE the first write of a name, and before and after every step. */
  onLedger?(hostname: string, ledger: MoveDnsLedger): Promise<void>;
}

const errText = (e: unknown): string => sanitizeText(e instanceof Error ? e.message : "provider error", 160);

export type Located = { credentialId: string; zoneId: string } | { problem: "no_provider" | "no_zone" | "zone_ambiguous" | "zone_inactive" | "zone_not_delegated" | "provider_error" | "unverified" | "unreadable"; detail?: string };

/**
 * The zone a name is changed in: the zone PUBLIC DNS delegates the name to. The delegation is read from public DNS (the nearest ancestor with an
 * NS set); the provider's zone must carry exactly that name, be active, and be assigned the very nameservers the public delegation lists. A
 * suffix match or an "active" flag is not evidence: a stale copy of a zone, or a zone the registrar does not delegate to, would match both. A name
 * set up through Tugra keeps its stored zone and credential, which must pass the same delegation check. A credential that cannot be read is a
 * provider error, never "no zone".
 */
export async function locateZone(dns: MoveDnsApi, lookup: DelegationLookup, input: { teamId: string; actorUserId: string }, teamCreds: string[], row: { dnsCredentialId: string | null; zoneId: string | null } | undefined, host: string): Promise<Located> {
  const d = await lookup.delegation(host).catch(() => ({ ok: false as const }));
  if (!d.ok) return { problem: "unreadable" };
  if (row?.zoneId && row.dnsCredentialId) {
    if (!(await dns.credentialInTeam(input.actorUserId, row.dnsCredentialId, input.teamId).catch(() => false))) return { problem: "unverified" };
    try {
      const info = await dns.zoneInfo(input.actorUserId, row.dnsCredentialId, row.zoneId);
      if (info.name !== d.apex || !nameServersMatch(info.nameServers, d.ns)) return { problem: "zone_not_delegated" };
      if (info.status !== "active") return { problem: "zone_inactive" };
      return { credentialId: row.dnsCredentialId, zoneId: row.zoneId };
    } catch (e) {
      return { problem: "provider_error", detail: errText(e) };
    }
  }
  if (teamCreds.length === 0) return { problem: "no_provider" };
  const found = new Map<string, { credentialId: string; zoneId: string; status: string; nameServers: string[] }>();
  let errors = 0;
  let last: string | undefined;
  for (const credentialId of teamCreds) {
    try {
      // the delegated apex itself: a provider's more specific zone that is not the delegated one is not the answer
      const z = await dns.findZoneFor(input.actorUserId, credentialId, d.apex);
      if (z && z.zoneName.toLowerCase() === d.apex && !found.has(z.zoneId)) found.set(z.zoneId, { credentialId, zoneId: z.zoneId, status: z.status, nameServers: z.nameServers });
    } catch (e) {
      errors++;
      last = errText(e);
    }
  }
  if (errors > 0) return { problem: "provider_error", ...(last ? { detail: last } : {}) };
  if (found.size === 0) return { problem: "no_zone" };
  // a copy of the zone left at a provider the name is not delegated to is no candidate; one whose nameservers could not be read may be
  const zones = [...found.values()];
  const live = zones.filter((z) => z.nameServers.length === 0 || nameServersMatch(z.nameServers, d.ns));
  if (live.length > 1) return { problem: "zone_ambiguous" };
  const z = live[0] ?? zones[0];
  if (!nameServersMatch(z.nameServers, d.ns)) return { problem: "zone_not_delegated" };
  if (z.status !== "active") return { problem: "zone_inactive" };
  return { credentialId: z.credentialId, zoneId: z.zoneId };
}

const rowIdsOf = (row: { recordIds?: unknown } | undefined, host: string): Set<string> => {
  const out = new Set<string>();
  if (Array.isArray(row?.recordIds)) for (const r of row!.recordIds as Array<{ name?: unknown; recordId?: unknown }>) if (r && typeof r.recordId === "string" && (typeof r.name !== "string" || r.name.toLowerCase() === host)) out.add(r.recordId);
  return out;
};

/** The provider's records at a name (zone located as above), or null when no single delegated, active zone holds the name. */
export async function readProviderRecords(deps: { db: MoveDnsDb; dns: MoveDnsApi; lookup: DelegationLookup }, input: { appId: string; teamId: string; actorUserId: string }, host: string): Promise<ProviderRec[] | null> {
  try {
    const rows = await deps.db.domain.findMany({ where: { applicationId: input.appId } }).catch(() => []);
    const teamCreds = await deps.dns.credentialIdsFor(input.teamId).catch(() => []);
    const where = await locateZone(deps.dns, deps.lookup, input, teamCreds, rows.find((r) => r.hostname.toLowerCase() === host), host);
    if ("problem" in where) return null;
    return await deps.dns.listRecordsFor(input.actorUserId, where.credentialId, where.zoneId, host);
  } catch {
    return null;
  }
}

const review = (hostname: string, reason: MoveDnsReason, extra: Partial<DomainDnsResult> = {}): DomainDnsResult => ({ hostname, outcome: "review", reason, records: [], proxied: null, ...extra });

/**
 * Point each of the app's own names at the new server through the connected provider. A name is written only when ALL of this holds: it is one
 * of the app's configured names (not an inferred alias), no other app claims it, its zone is the one public DNS delegates it to, the records
 * about to change are shown to be the app's own (Domain row, or the snapshot taken when the move started, unchanged), and they hold the old
 * server's own addresses. Each write is announced in the ledger first, each record is re-read right before it, and a result that is already
 * there at the first attempt is someone else's change, not the move's. Only the content is written. Anything unproven is a review, never a write.
 */
export async function repointDomains(deps: { db: MoveDnsDb; dns: MoveDnsApi; lookup: DelegationLookup }, input: RepointInput): Promise<DomainDnsResult[]> {
  const direction = input.direction ?? "forward";
  const rows = await deps.db.domain.findMany({ where: { applicationId: input.appId } }).catch(() => []);
  const rowOf = new Map(rows.map((r) => [r.hostname.toLowerCase(), r]));
  let teamCreds: string[] | null = null;
  const out: DomainDnsResult[] = [];
  for (const host of input.aliases ?? []) out.push(review(host, "alias"));
  for (const host of input.hosts) {
    try {
      if (input.competing?.has(host)) {
        out.push(review(host, "competing_claim"));
        continue;
      }
      teamCreds ??= await deps.dns.credentialIdsFor(input.teamId).catch(() => []);
      const where = await locateZone(deps.dns, deps.lookup, input, teamCreds, rowOf.get(host), host);
      if ("problem" in where) {
        // no provider or no zone: nothing here can be verified, the caller reads public DNS and decides what a person may be told to type
        const none = where.problem === "no_provider" || where.problem === "no_zone";
        out.push({ hostname: host, outcome: where.problem === "provider_error" ? "failed" : none ? "manual" : "review", reason: none && !input.requested ? "not_requested" : where.problem, records: [], proxied: null, ...(where.detail ? { detail: where.detail } : {}) });
        continue;
      }
      // a restart in the middle of a write: finish by record id and intent, never plan again over a half-written name
      const stored = input.ledgers?.get(host);
      if (stored && stored.steps.some((s) => !s.written)) {
        out.push(await apply(deps.dns, input, host, stored));
        continue;
      }
      const before = await deps.dns.listRecordsFor(input.actorUserId, where.credentialId, where.zoneId, host);
      const d = decideRepoint(host, before, input.from, input.to);
      if (d.kind === "already_target") {
        out.push({ hostname: host, outcome: "already_target", records: [], proxied: d.proxied });
        continue;
      }
      if (d.kind === "review") {
        out.push({ hostname: host, outcome: "review", reason: d.reason, records: [], proxied: d.proxied, observed: d.observed });
        continue;
      }
      // the move may only touch what it can prove is the app's own
      const own = ownershipVerdict(d.steps, d.before, { snapshot: input.snapshots?.get(host), rowRecordIds: rowIdsOf(rowOf.get(host), host) });
      if (!own.ok) {
        out.push({ hostname: host, outcome: "review", reason: own.reason, records: [], proxied: d.proxied, observed: d.before.map((r) => r.content) });
        continue;
      }
      if (!input.requested) {
        // read only: nothing is written, but these are verified records of the app's own with their real proxy flag and TTL
        out.push({ hostname: host, outcome: "manual", reason: "not_requested", records: d.records, proxied: d.proxied });
        continue;
      }
      out.push(await apply(deps.dns, input, host, { credentialId: where.credentialId, zoneId: where.zoneId, direction, steps: d.steps, after: d.after }));
    } catch (e) {
      out.push({ hostname: host, outcome: "failed", reason: "provider_error", records: [], proxied: null, detail: errText(e) });
    }
  }
  return out;
}

const recordsOf = (steps: MoveDnsLedgerStep[]): MoveDnsRecord[] => steps.map((s) => ({ type: s.type, name: s.name, oldValue: s.old.content, newValue: s.new?.content ?? null, proxied: s.new ? s.new.proxied : s.old.proxied, ttl: s.new ? s.new.ttl : s.old.ttl }));

async function apply(dns: MoveDnsApi, input: RepointInput, host: string, ledger: MoveDnsLedger): Promise<DomainDnsResult> {
  const persist = async () => void (await input.onLedger?.(host, ledger));
  const records = recordsOf(ledger.steps);
  const proxied = ledger.steps.some((s) => (s.new ?? s.old).proxied);
  // the plan is stored first: from here on a crash leaves the exact zone and every record's before and after
  await persist();
  try {
    await dns.applyGuarded(input.actorUserId, ledger.credentialId, ledger.zoneId, ledger.steps, persist);
  } catch (e) {
    // a half-written name is worse than an unchanged one: put back what was written (only where the RRset is still what we left), say so
    let restored = false;
    try {
      const r = await dns.restoreGuarded(input.actorUserId, ledger.credentialId, ledger.zoneId, ledger, persist);
      restored = r.conflicts.length === 0;
    } catch {
      restored = false;
    }
    await persist().catch(() => undefined);
    if (e instanceof RecordChangedError) return { hostname: host, outcome: "review", reason: "changed_meanwhile", records: [], proxied, ledger, detail: restored ? "nothing of this name was left changed" : "some records may have changed" };
    return { hostname: host, outcome: "failed", reason: "provider_error", records, proxied, ledger, detail: `${errText(e)}${restored ? " (changes put back)" : " (some records may have changed)"}` };
  }
  // the real answer: read the provider again; the record must hold the new content and still have its own TTL and proxy flag
  try {
    const after = await dns.listRecordsFor(input.actorUserId, ledger.credentialId, ledger.zoneId, host);
    const bad = ledger.steps.some((s) => {
      const cur = after.find((r) => r.id === s.recordId);
      if (s.new === null) return !!cur;
      return !cur || cur.content !== s.new.content || cur.proxied !== s.old.proxied || cur.ttl !== s.old.ttl;
    });
    if (bad) return { hostname: host, outcome: "failed", reason: "verify_failed", records, proxied, ledger, detail: "the provider does not show the new records" };
  } catch (e) {
    return { hostname: host, outcome: "failed", reason: "verify_failed", records, proxied, ledger, detail: errText(e) };
  }
  return { hostname: host, outcome: "repointed", records, proxied, ledger };
}

/**
 * Is the zone a stored ledger wrote into still the zone public DNS delegates the name to (the same evidence {@link locateZone} asks for before a
 * write: public delegation read, credential still the team's, zone name = the delegated apex, nameservers the delegated ones, zone active)? A
 * ledger is history: before it is replayed the name must still be where it was written.
 */
export async function ledgerZoneDelegated(deps: { dns: MoveDnsApi; lookup: DelegationLookup }, input: { teamId: string; actorUserId: string }, host: string, ledger: MoveDnsLedger): Promise<boolean> {
  const d = await deps.lookup.delegation(host).catch(() => ({ ok: false as const }));
  if (!d.ok) return false;
  try {
    if (!(await deps.dns.credentialInTeam(input.actorUserId, ledger.credentialId, input.teamId))) return false;
    const info = await deps.dns.zoneInfo(input.actorUserId, ledger.credentialId, ledger.zoneId);
    return info.name === d.apex && nameServersMatch(info.nameServers, d.ns) && info.status === "active";
  } catch {
    return false;
  }
}

/**
 * Put back what a move wrote, judged by its ledger (never by what a resolver shows): only while the whole RRset at the name is exactly what the
 * move left, so a record the owner replaced or added since (a new AAAA included) is a conflict for the owner, not something to undo or recreate.
 */
export async function restoreDomains(deps: { dns: MoveDnsApi }, input: { actorUserId: string; ledgers: Map<string, MoveDnsLedger>; onLedger?(hostname: string, ledger: MoveDnsLedger): Promise<void> }): Promise<DomainDnsResult[]> {
  const out: DomainDnsResult[] = [];
  for (const [host, ledger] of input.ledgers) {
    if (!ledger.steps.some((s) => (s.written || s.intent) && !s.restored)) continue;
    try {
      const r = await deps.dns.restoreGuarded(input.actorUserId, ledger.credentialId, ledger.zoneId, ledger, async () => void (await input.onLedger?.(host, ledger)));
      if (r.restored === 0 && r.conflicts.length === 0) continue; // nothing of this name had reached the provider
      const records = recordsOf(ledger.steps.filter((s) => s.restored)).map((x) => ({ ...x, oldValue: x.newValue, newValue: x.oldValue }));
      out.push(r.conflicts.length ? { hostname: host, outcome: "review", reason: "changed_meanwhile", records: [], proxied: null, ledger } : { hostname: host, outcome: "repointed_back", records, proxied: ledger.steps.some((s) => s.old.proxied), ledger });
    } catch (e) {
      out.push({ hostname: host, outcome: "failed", reason: "provider_error", records: [], proxied: null, detail: errText(e), ledger });
    }
  }
  return out;
}
