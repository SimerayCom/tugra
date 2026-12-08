import type { MoveDnsOutcome, MoveDnsReason, MoveDnsRecord } from "@tugra/shared";
import type { DnsAutomationService } from "../dns/dns-automation.service";
import { sanitizeText, type LedgerRecord, type ProviderRec, type TargetIps } from "../cutover/cutover.logic";
import { decideRepoint } from "./move-domain-plan";

/** The slice of PrismaService the repoint reads: the Domain rows say which credential a name was set up with. */
export interface MoveDnsDb {
  domain: {
    findMany(args: { where: { applicationId: string } }): Promise<{ hostname: string; dnsCredentialId: string | null }[]>;
  };
}

/** The slice of the DNS service the repoint uses (the cutover primitives that keep the proxy flag and the TTL). */
export type MoveDnsApi = Pick<DnsAutomationService, "findZoneFor" | "listRecordsFor" | "applyLedger" | "restoreLedger" | "upsertDomainRow" | "credentialIdsFor">;

export interface DomainDnsResult {
  hostname: string;
  outcome: MoveDnsOutcome;
  reason?: MoveDnsReason;
  /** The records changed (repointed), or the records the owner has to change (manual / failed). */
  records: MoveDnsRecord[];
  proxied: boolean | null;
  detail?: string;
}

export interface RepointInput {
  appId: string;
  teamId: string;
  actorUserId: string;
  hosts: string[];
  /** The addresses the names point at now (the old server) and must point at (the new one). */
  from: TargetIps;
  to: TargetIps;
  /** The owner asked for the DNS to be changed. Without it nothing is written; every name is reported with the records to change. */
  requested: boolean;
}

const errText = (e: unknown): string => sanitizeText(e instanceof Error ? e.message : "provider error", 160);

/** The zone and credential a name lives under: the credential its Domain row used first, then each credential of the team. */
async function locate(
  dns: MoveDnsApi,
  actor: string,
  teamCreds: string[],
  rowCred: string | null,
  host: string,
): Promise<{ credentialId: string; zoneId: string } | { error: "no_provider" | "no_zone" | "provider_error"; detail?: string }> {
  const order = [...new Set([...(rowCred ? [rowCred] : []), ...teamCreds])];
  if (order.length === 0) return { error: "no_provider" };
  let answered = false;
  let lastErr: string | undefined;
  for (const credentialId of order) {
    try {
      const z = await dns.findZoneFor(actor, credentialId, host);
      answered = true;
      if (z) return { credentialId, zoneId: z.zoneId };
    } catch (e) {
      lastErr = errText(e);
    }
  }
  return answered ? { error: "no_zone" } : { error: "provider_error", detail: lastErr };
}

/** The provider's records at a name (credential from its Domain row first, then the team's), or null when no provider holds the name. */
export async function readProviderRecords(deps: { db: MoveDnsDb; dns: MoveDnsApi }, input: { appId: string; teamId: string; actorUserId: string }, host: string): Promise<ProviderRec[] | null> {
  try {
    const rows = await deps.db.domain.findMany({ where: { applicationId: input.appId } }).catch(() => []);
    const cred = rows.find((r) => r.hostname.toLowerCase() === host)?.dnsCredentialId ?? null;
    const teamCreds = await deps.dns.credentialIdsFor(input.teamId).catch(() => []);
    const where = await locate(deps.dns, input.actorUserId, teamCreds, cred, host);
    if ("error" in where) return null;
    return await deps.dns.listRecordsFor(input.actorUserId, where.credentialId, where.zoneId, host);
  } catch {
    return null;
  }
}

const same = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/**
 * Point each of an app's names at the new server through the connected DNS provider: every name (the apex, www, subdomains, extra
 * domains), with the proxy flag and the TTL of each record kept. A record is changed only when it points at the old server (see
 * decideRepoint); anything else, a name with no provider or no zone, is reported as manual with the records to type. Without the owner's
 * request the provider is only read, so the list to type still carries each record's real proxy flag and TTL. After the write
 * the provider is read again: a record that is not what was planned is a failure, never a success. Nothing throws: one name's trouble
 * does not stop the others.
 */
export async function repointDomains(deps: { db: MoveDnsDb; dns: MoveDnsApi }, input: RepointInput): Promise<DomainDnsResult[]> {
  const rows = await deps.db.domain.findMany({ where: { applicationId: input.appId } }).catch(() => []);
  const credOf = new Map(rows.map((r) => [r.hostname.toLowerCase(), r.dnsCredentialId]));
  let teamCreds: string[] | null = null;
  const out: DomainDnsResult[] = [];
  for (const host of input.hosts) {
    try {
      teamCreds ??= await deps.dns.credentialIdsFor(input.teamId).catch(() => []);
      const where = await locate(deps.dns, input.actorUserId, teamCreds, credOf.get(host) ?? null, host);
      if ("error" in where) {
        if (!input.requested) {
          out.push({ hostname: host, outcome: "manual", reason: "not_requested", records: [], proxied: null });
          continue;
        }
        out.push({ hostname: host, outcome: where.error === "provider_error" ? "failed" : "manual", reason: where.error, records: [], proxied: null, ...(where.detail ? { detail: where.detail } : {}) });
        continue;
      }
      const before: ProviderRec[] = await deps.dns.listRecordsFor(input.actorUserId, where.credentialId, where.zoneId, host);
      const d = decideRepoint(host, before, input.from, input.to);
      if (d.kind === "already_target") {
        out.push({ hostname: host, outcome: "already_target", records: [], proxied: d.proxied });
        continue;
      }
      if (d.kind === "skip") {
        out.push({ hostname: host, outcome: "manual", reason: d.reason, records: d.records, proxied: d.proxied });
        continue;
      }
      if (!input.requested) {
        // read only: nothing is written, but the owner gets the exact records (with their real proxy flag and TTL) to change
        out.push({ hostname: host, outcome: "manual", reason: "not_requested", records: d.records, proxied: d.proxied });
        continue;
      }
      out.push(await apply(deps.dns, input, host, where, d.steps, d.records, d.proxied, credOf.has(host)));
    } catch (e) {
      out.push({ hostname: host, outcome: "failed", reason: "provider_error", records: [], proxied: null, detail: errText(e) });
    }
  }
  return out;
}

async function apply(
  dns: MoveDnsApi,
  input: RepointInput,
  host: string,
  where: { credentialId: string; zoneId: string },
  steps: LedgerRecord[],
  records: MoveDnsRecord[],
  proxied: boolean,
  hadRow: boolean,
): Promise<DomainDnsResult> {
  const ledger = steps.map((s) => ({ ...s }));
  try {
    await dns.applyLedger(input.actorUserId, where.credentialId, where.zoneId, ledger);
  } catch (e) {
    // a half-written name is worse than an unchanged one: put back what was written, say so
    let restored = false;
    try {
      const r = await dns.restoreLedger(input.actorUserId, where.credentialId, where.zoneId, ledger, { force: false });
      restored = r.conflicts.length === 0;
    } catch {
      restored = false;
    }
    return { hostname: host, outcome: "failed", reason: "provider_error", records, proxied, detail: `${errText(e)}${restored ? " (changes put back)" : " (some records may have changed)"}` };
  }
  // the real answer: read the provider again and compare with what was planned
  try {
    const after = await dns.listRecordsFor(input.actorUserId, where.credentialId, where.zoneId, host);
    const wantA = ledger.filter((s) => s.type === "A" && s.new).map((s) => s.new!.content);
    const wantAaaa = ledger.filter((s) => s.type === "AAAA" && s.new).map((s) => s.new!.content);
    const nowA = after.filter((r) => r.type === "A").map((r) => r.content);
    const nowAaaa = after.filter((r) => r.type === "AAAA").map((r) => r.content);
    const aaaaTouched = wantAaaa.length > 0 || ledger.some((s) => s.type === "AAAA" && s.old && !s.new);
    if (!same(nowA, wantA) || (aaaaTouched && !same(nowAaaa, wantAaaa))) {
      return { hostname: host, outcome: "failed", reason: "verify_failed", records, proxied, detail: "the provider does not show the new records" };
    }
  } catch (e) {
    return { hostname: host, outcome: "failed", reason: "verify_failed", records, proxied, detail: errText(e) };
  }
  // the ownership ledger: a record Tugra created is its to clean up later; the rest stays the owner's
  if (hadRow || ledger.some((s) => !s.old && s.new)) await dns.upsertDomainRow(input.appId, host, where.credentialId, where.zoneId, ledger).catch(() => undefined);
  return { hostname: host, outcome: "repointed", records, proxied };
}
