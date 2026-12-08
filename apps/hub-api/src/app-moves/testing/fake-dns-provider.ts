import { stepAction, type LedgerRecord, type ProviderRec } from "../../cutover/cutover.logic";
import type { MoveDnsApi } from "../move-dns";

/** Test-only: an in-memory Cloudflare zone behind the slice of the DNS service a move uses. Records what was written. */
export class FakeDnsProvider {
  records: ProviderRec[] = [];
  /** hostname suffixes the credential can see; a name outside them has no zone. */
  zones = new Set<string>(["example.com"]);
  credentials = ["cred1"];
  failApplyAt: number | null = null;
  failFind = false;
  /** The provider silently ignores writes (to prove the read-back catches it). */
  ignoreWrites = false;
  applied: LedgerRecord[][] = [];
  rows: Array<{ appId: string; host: string }> = [];
  private n = 0;

  add(r: Pick<ProviderRec, "type" | "name" | "content"> & Partial<ProviderRec>): ProviderRec {
    const rec = { ttl: 300, proxied: false, ...r, id: r.id ?? `r${++this.n}` } as ProviderRec;
    this.records.push(rec);
    return rec;
  }

  api(): MoveDnsApi {
    const self = this;
    return {
      credentialIdsFor: async () => self.credentials,
      findZoneFor: async (_u: string, _c: string, host: string) => {
        if (self.failFind) throw new Error("cloudflare 500");
        const z = [...self.zones].find((x) => host === x || host.endsWith(`.${x}`));
        return z ? { zoneId: `zone-${z}`, zoneName: z, apex: host === z, sslMode: "strict" } : null;
      },
      listRecordsFor: async (_u: string, _c: string, _z: string, host: string) => self.records.filter((r) => r.name === host).map((r) => ({ ...r })),
      applyLedger: async (_u: string, _c: string, _z: string, steps: LedgerRecord[]) => {
        self.applied.push(steps.map((s) => ({ ...s })));
        let i = 0;
        for (const s of steps) {
          if (self.failApplyAt === i++) throw new Error("cloudflare 429");
          const a = stepAction(s);
          if (self.ignoreWrites) {
            s.written = true;
            continue;
          }
          if (a === "update") Object.assign(self.records.find((r) => r.id === s.recordId)!, s.new);
          else if (a === "delete") self.records = self.records.filter((r) => r.id !== s.recordId);
          else if (a === "create") self.add({ type: s.type, name: s.name, ...s.new! });
          s.written = true;
        }
        return steps;
      },
      restoreLedger: async (_u: string, _c: string, _z: string, steps: LedgerRecord[]) => {
        for (const s of steps.filter((x) => x.written)) if (stepAction(s) === "update") Object.assign(self.records.find((r) => r.id === s.recordId)!, s.old);
        return { restored: 1, conflicts: [] };
      },
      upsertDomainRow: async (appId: string, host: string) => {
        self.rows.push({ appId, host });
      },
    } as unknown as MoveDnsApi;
  }
}
