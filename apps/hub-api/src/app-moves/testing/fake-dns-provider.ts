import type { ProviderRec } from "../../cutover/cutover.logic";
import { DnsAutomationService } from "../../dns/dns-automation.service";
import { CloudflareApiError } from "../../tunnel/cloudflare-api.client";
import type { MoveDnsApi } from "../move-dns";

export interface FakeZone {
  name: string;
  id: string;
  status: string;
  /** which credential sees it ("*" = all) */
  cred: string;
  /** the nameservers the provider assigned to the zone (default: the pair public DNS delegates to) */
  ns?: string[];
  /** public DNS delegates the name to this zone (false: a stale or undelegated copy) */
  delegated?: boolean;
}

export const FAKE_NS = ["ns1.cf.test", "ns2.cf.test"];

/**
 * Test-only: an in-memory Cloudflare behind the REAL DnsAutomationService (so the guarded writes, the zone and credential checks run as in
 * production). Records live per zone; a credential only sees the zones it is given.
 */
export class FakeDnsProvider {
  zones: FakeZone[] = [{ name: "example.com", id: "zone-example.com", status: "active", cred: "*" }];
  credentials = ["cred1"];
  /** credentials that belong to another team */
  foreignCreds = new Set<string>();
  failFind = false;
  failFindFor = new Set<string>();
  /** the Nth write (patch / delete / create, from 0) fails */
  failWriteAt: number | null = null;
  /** the provider answers the write but does not apply it */
  ignoreWrites = false;
  /** runs right before each write: a customer edit that lands between the read and the write */
  beforeWrite?: (op: "patch" | "delete" | "create", id: string) => void;
  writes: Array<{ op: string; id: string; body?: unknown }> = [];
  private byZone = new Map<string, ProviderRec[]>();
  private n = 0;

  /** the records of the default zone */
  get records(): ProviderRec[] {
    return this.zone("zone-example.com");
  }
  zone(id: string): ProviderRec[] {
    if (!this.byZone.has(id)) this.byZone.set(id, []);
    return this.byZone.get(id)!;
  }

  add(r: Pick<ProviderRec, "type" | "name" | "content"> & Partial<ProviderRec>, zoneId = "zone-example.com"): ProviderRec {
    const rec = { ttl: 300, proxied: false, ...r, id: r.id ?? `r${++this.n}` } as ProviderRec;
    this.zone(zoneId).push(rec);
    return rec;
  }

  get applied(): Array<{ op: string; id: string; body?: unknown }> {
    return this.writes;
  }

  /** public delegations by name (an override); otherwise the longest DELEGATED zone that is a suffix of the name, or an unrelated zone elsewhere */
  delegations: Record<string, { apex: string; ns: string[] }> = {};
  delegationFails = false;

  /** The public-DNS side: where a name is delegated. */
  lookup() {
    const self = this;
    return {
      delegation: async (host: string): Promise<{ ok: true; apex: string; ns: string[] } | { ok: false }> => {
        if (self.delegationFails) return { ok: false };
        if (self.delegations[host]) return { ok: true, ...self.delegations[host] };
        const z = self.zones.filter((x) => x.delegated !== false && (host === x.name || host.endsWith(`.${x.name}`))).sort((a, b) => b.name.length - a.name.length)[0];
        if (z) return { ok: true, apex: z.name, ns: FAKE_NS };
        const labels = host.split(".");
        return { ok: true, apex: labels.slice(-2).join("."), ns: ["ns.elsewhere.test"] };
      },
    };
  }

  api(): MoveDnsApi & { applyGuarded: DnsAutomationService["applyGuarded"] } {
    const self = this;
    let writeNo = 0;
    const write = (op: "patch" | "delete" | "create", id: string, fn: () => void, body?: unknown) => {
      self.beforeWrite?.(op, id);
      if (self.failWriteAt === writeNo++) throw new CloudflareApiError("cloudflare 429", 429);
      self.writes.push({ op, id, body });
      if (!self.ignoreWrites) fn();
    };
    const visible = (token: string) => self.zones.filter((z) => z.cred === "*" || z.cred === token);
    const cf = {
      findZoneForHostname: async (token: string, host: string) => {
        if (self.failFind || self.failFindFor.has(token)) throw new CloudflareApiError("cloudflare 500", 500);
        const z = visible(token)
          .filter((x) => host === x.name || host.endsWith(`.${x.name}`))
          .sort((a, b) => b.name.length - a.name.length)[0];
        if (!z) throw new CloudflareApiError("no zone", 404);
        return { zoneId: z.id, zoneName: z.name };
      },
      getZoneSslMode: async () => "strict",
      getZoneInfo: async (_t: string, zoneId: string) => {
        const z = self.zones.find((x) => x.id === zoneId);
        if (!z) throw new CloudflareApiError("no zone", 404);
        return { name: z.name, status: z.status, nameServers: z.ns ?? FAKE_NS };
      },
      listDnsRecords: async (_t: string, zoneId: string, f?: { name?: string; type?: string }) =>
        self.zone(zoneId).filter((r) => (!f?.name || r.name === f.name) && (!f?.type || r.type === f.type)).map((r) => ({ ...r })),
      patchDnsRecord: async (_t: string, zoneId: string, id: string, body: Partial<ProviderRec>) => write("patch", id, () => Object.assign(self.zone(zoneId).find((r) => r.id === id)!, body), body),
      deleteDnsRecord: async (_t: string, zoneId: string, id: string) => write("delete", id, () => void self.byZone.set(zoneId, self.zone(zoneId).filter((r) => r.id !== id))),
      createDnsRecord: async (_t: string, zoneId: string, body: Omit<ProviderRec, "id">) => {
        let rid = "";
        write("create", "", () => (rid = self.add(body, zoneId).id), body);
        return { recordId: rid };
      },
    };
    const creds = {
      resolveToken: async (_u: string, id: string) => ({ token: id, cfAccountId: null, provider: "cloudflare", teamId: self.foreignCreds.has(id) ? "other-team" : "t1" }),
      credentialsForTeam: async () => self.credentials.map((id) => ({ id, cfAccountId: null, provider: "cloudflare" })),
    };
    return new DnsAutomationService({} as never, {} as never, {} as never, cf as never, {} as never, creds as never, {} as never) as never;
  }
}
