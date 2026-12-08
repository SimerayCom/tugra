import type { MoveDnsLedger, MoveDnsLedgerStep, MoveDnsOutcome, MoveDnsReason, MoveDnsRecord } from "@tugra/shared";
import { RecordChangedError, type DnsAutomationService } from "../dns/dns-automation.service";
import { sanitizeText, type ProviderRec } from "../cutover/cutover.logic";
import { decideRepoint, type ServerAddrs } from "./move-domain-plan";

/** The slice of PrismaService the repoint reads: the Domain rows say which credential and zone a name was set up with. */
export interface MoveDnsDb {
  domain: {
    findMany(args: { where: { applicationId: string } }): Promise<{ hostname: string; dnsCredentialId: string | null; zoneId: string | null }[]>;
  };
}

/** The slice of the DNS service the repoint uses. */
export type MoveDnsApi = Pick<DnsAutomationService, "findZoneFor" | "listRecordsFor" | "applyGuarded" | "restoreGuarded" | "credentialIdsFor" | "credentialInTeam">;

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
  /** The ledgers a previous pass stored (a restart in the middle of a write): reconciled by record id before anything new is planned. */
  ledgers?: Map<string, MoveDnsLedger>;
  /** Called with the exact zone and the before/after ledger BEFORE the first write of a name, and after every step. */
  onLedger?(hostname: string, ledger: MoveDnsLedger): Promise<void>;
}

const errText = (e: unknown): string => sanitizeText(e instanceof Error ? e.message : "provider error", 160);

export type Located = { credentialId: string; zoneId: string } | { problem: "no_provider" | "no_zone" | "zone_ambiguous" | "zone_inactive" | "provider_error" | "unverified"; detail?: string };

/**
 * The zone a name is changed in. A name that was set up through Tugra keeps the zone and credential it was set up with (and the credential
 * must still belong to the team). Any other name is looked up in every credential of the team: the most specific zone wins, two different
 * zones of that name are ambiguous, an inactive zone is refused, and a credential that cannot be read is an error, never "no zone".
 */
export async function locateZone(dns: MoveDnsApi, input: { teamId: string; actorUserId: string }, teamCreds: string[], row: { dnsCredentialId: string | null; zoneId: string | null } | undefined, host: string): Promise<Located> {
  if (row?.zoneId && row.dnsCredentialId) {
    const ok = await dns.credentialInTeam(input.actorUserId, row.dnsCredentialId, input.teamId).catch(() => false);
    return ok ? { credentialId: row.dnsCredentialId, zoneId: row.zoneId } : { problem: "unverified" };
  }
  if (teamCreds.length === 0) return { problem: "no_provider" };
  const found = new Map<string, { credentialId: string; zoneId: string; zoneName: string; status: string }>();
  let errors = 0;
  let last: string | undefined;
  for (const credentialId of teamCreds) {
    try {
      const z = await dns.findZoneFor(input.actorUserId, credentialId, host);
      if (z && !found.has(`${z.zoneId}`)) found.set(z.zoneId, { credentialId, zoneId: z.zoneId, zoneName: z.zoneName, status: z.status });
    } catch (e) {
      errors++;
      last = errText(e);
    }
  }
  // a credential that could not be read might hold a more specific zone: the answer is not "no zone" and not a guess either
  if (errors > 0) return { problem: "provider_error", ...(last ? { detail: last } : {}) };
  if (found.size === 0) return { problem: "no_zone" };
  const longest = Math.max(...[...found.values()].map((z) => z.zoneName.length));
  const top = [...found.values()].filter((z) => z.zoneName.length === longest);
  if (top.length > 1) return { problem: "zone_ambiguous" };
  if (top[0].status !== "active") return { problem: "zone_inactive" };
  return { credentialId: top[0].credentialId, zoneId: top[0].zoneId };
}

/** The provider's records at a name (zone located as above), or null when no single active zone holds the name. */
export async function readProviderRecords(deps: { db: MoveDnsDb; dns: MoveDnsApi }, input: { appId: string; teamId: string; actorUserId: string }, host: string): Promise<ProviderRec[] | null> {
  try {
    const rows = await deps.db.domain.findMany({ where: { applicationId: input.appId } }).catch(() => []);
    const teamCreds = await deps.dns.credentialIdsFor(input.teamId).catch(() => []);
    const where = await locateZone(deps.dns, input, teamCreds, rows.find((r) => r.hostname.toLowerCase() === host), host);
    if ("problem" in where) return null;
    return await deps.dns.listRecordsFor(input.actorUserId, where.credentialId, where.zoneId, host);
  } catch {
    return null;
  }
}

const review = (hostname: string, reason: MoveDnsReason, extra: Partial<DomainDnsResult> = {}): DomainDnsResult => ({ hostname, outcome: "review", reason, records: [], proxied: null, ...extra });

/**
 * Point each of the app's own names at the new server through the connected provider. A name is written only when all of this holds: it is
 * one of the app's configured names (not an inferred alias), no other app claims it, its zone is established (stored zone, or the single most
 * specific active zone), and its A/AAAA records at the exact name hold the old server's own addresses. Each record is re-read right before its
 * write and left alone if anyone changed it; only the content is written, so the proxy flag and the TTL stay the record's own. The exact zone
 * and the before/after ledger are handed to `onLedger` before the first write, so a crash or a rollback knows what was done. Nothing throws.
 */
export async function repointDomains(deps: { db: MoveDnsDb; dns: MoveDnsApi }, input: RepointInput): Promise<DomainDnsResult[]> {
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
      const where = await locateZone(deps.dns, input, teamCreds, rowOf.get(host), host);
      if ("problem" in where) {
        // no provider or no zone: nothing here can be verified, the caller reads public DNS and decides what a person may be told to type
        const none = where.problem === "no_provider" || where.problem === "no_zone";
        out.push({ hostname: host, outcome: where.problem === "provider_error" ? "failed" : none ? "manual" : "review", reason: none && !input.requested ? "not_requested" : where.problem, records: [], proxied: null, ...(where.detail ? { detail: where.detail } : {}) });
        continue;
      }
      // a restart in the middle of a write: finish by record id, never plan again over a half-written name
      const stored = input.ledgers?.get(host);
      if (stored && stored.steps.some((s) => !s.written)) {
        out.push(await apply(deps.dns, input, host, stored, direction));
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
      if (!input.requested) {
        // read only: nothing is written, but these are verified records of the app's own with their real proxy flag and TTL
        out.push({ hostname: host, outcome: "manual", reason: "not_requested", records: d.records, proxied: d.proxied });
        continue;
      }
      out.push(await apply(deps.dns, input, host, { credentialId: where.credentialId, zoneId: where.zoneId, direction, steps: d.steps }, direction));
    } catch (e) {
      out.push({ hostname: host, outcome: "failed", reason: "provider_error", records: [], proxied: null, detail: errText(e) });
    }
  }
  return out;
}

const recordsOf = (steps: MoveDnsLedgerStep[]): MoveDnsRecord[] => steps.map((s) => ({ type: s.type, name: s.name, oldValue: s.old.content, newValue: s.new?.content ?? null, proxied: s.new ? s.new.proxied : s.old.proxied, ttl: s.new ? s.new.ttl : s.old.ttl }));

async function apply(dns: MoveDnsApi, input: RepointInput, host: string, ledger: MoveDnsLedger, direction: "forward" | "reverse"): Promise<DomainDnsResult> {
  const persist = async () => void (await input.onLedger?.(host, ledger));
  const records = recordsOf(ledger.steps);
  const proxied = ledger.steps.some((s) => (s.new ?? s.old).proxied);
  // the plan is stored first: from here on a crash leaves the exact zone and every record's before and after
  await persist();
  try {
    await dns.applyGuarded(input.actorUserId, ledger.credentialId, ledger.zoneId, ledger.steps, persist);
  } catch (e) {
    // a half-written name is worse than an unchanged one: put back what was written (only where it is still what we left), say so
    let restored = false;
    try {
      const r = await dns.restoreGuarded(input.actorUserId, ledger.credentialId, ledger.zoneId, ledger.steps, persist);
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
  void direction;
  return { hostname: host, outcome: "repointed", records, proxied, ledger };
}

/**
 * Put back what a move wrote, judged by its ledger (never by what a resolver shows): a record is restored only if it still is exactly what
 * the move left. A record someone changed since is not touched; the name is returned for the owner to look at.
 */
export async function restoreDomains(deps: { dns: MoveDnsApi }, input: { actorUserId: string; ledgers: Map<string, MoveDnsLedger>; onLedger?(hostname: string, ledger: MoveDnsLedger): Promise<void> }): Promise<DomainDnsResult[]> {
  const out: DomainDnsResult[] = [];
  for (const [host, ledger] of input.ledgers) {
    if (!ledger.steps.some((s) => s.written && !s.restored)) continue;
    try {
      const r = await deps.dns.restoreGuarded(input.actorUserId, ledger.credentialId, ledger.zoneId, ledger.steps, async () => void (await input.onLedger?.(host, ledger)));
      const records = recordsOf(ledger.steps).map((x) => ({ ...x, oldValue: x.newValue, newValue: x.oldValue }));
      out.push(r.conflicts.length ? { hostname: host, outcome: "review", reason: "changed_meanwhile", records: [], proxied: null, ledger } : { hostname: host, outcome: "repointed_back", records, proxied: ledger.steps.some((s) => s.old.proxied), ledger });
    } catch (e) {
      out.push({ hostname: host, outcome: "failed", reason: "provider_error", records: [], proxied: null, detail: errText(e), ledger });
    }
  }
  return out;
}

