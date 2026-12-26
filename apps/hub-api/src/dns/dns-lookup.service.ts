import { Injectable } from "@nestjs/common";
import { promises as dns } from "node:dns";
import { isAlwaysBlockedIp, isPublicIp } from "../common/observed-ip";
import { isHostedHub, isPublicIp as isStrictlyPublicIp, PUBLIC_RESOLVERS } from "../common/public-ip";

/** A resolver answer that says what it knows: an empty list is an answer (the name has no such record), `ok: false` is a timeout or a failure (unknown). */
export type Observed = { ok: true; addresses: string[] } | { ok: false };
/** The three public resolvers a switch is checked with, by the address they are known under, and their IPv6 one for a hub without IPv4. */
const PUBLIC_CHECKS = { "1.1.1.1": "2606:4700:4700::1111", "8.8.8.8": "2001:4860:4860::8888", "9.9.9.9": "2620:fe::fe" } as const;
/** Only addresses the public internet can reach are queried: a nameserver name that points at a private, loopback or link-local address is never asked. */
const publicOnly = (ips: string[]): string[] => ips.filter((ip) => isPublicIp(ip) && !isAlwaysBlockedIp(ip) && (!isHostedHub() || isStrictlyPublicIp(ip)));

/**
 * A thin, injectable wrapper over the system resolver so DnsAutomationService.verify can do a real public-DNS
 * lookup while staying trivially mockable in tests. Each method resolves to the record values, or an empty
 * array when the name does not resolve for that type (ENOTFOUND/ENODATA) — a missing record is "not yet
 * propagated", never an exception the caller has to special-case.
 */
@Injectable()
export class DnsLookupService {
  async resolve4(hostname: string): Promise<string[]> {
    return this.safe(() => this.system().resolve4(hostname));
  }

  async resolve6(hostname: string): Promise<string[]> {
    return this.safe(() => this.system().resolve6(hostname));
  }

  async resolveCname(hostname: string): Promise<string[]> {
    return this.safe(() => this.system().resolveCname(hostname));
  }

  /** The CAA values (`flags tag "value"`) in force at `hostname`: the nearest name (itself, then its parents) that has any. */
  async resolveCaa(hostname: string): Promise<string[]> {
    const labels = hostname.split(".");
    for (let i = 0; i <= labels.length - 2; i++) {
      const rows = await this.caaRows(labels.slice(i).join("."));
      if (rows.length) return rows.map((r) => `${r.critical ?? 0} ${r.issue !== undefined ? "issue" : r.issuewild !== undefined ? "issuewild" : "iodef"} "${r.issue ?? r.issuewild ?? r.iodef ?? ""}"`);
    }
    return [];
  }

  protected async caaRows(name: string): Promise<Array<{ critical?: number; issue?: string; issuewild?: string; iodef?: string }>> {
    try {
      return await this.system().resolveCaa(name);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") return [];
      throw e;
    }
  }

  /** A/AAAA answers with their TTL as the (caching) system resolver reports it. NOTE the TTL decays in the cache —
   *  use {@link resolveAuthoritative} when the real configured TTL matters. */
  async resolveWithTtl(hostname: string, type: "A" | "AAAA"): Promise<Array<{ address: string; ttl: number }>> {
    return this.safeRows(() => (type === "A" ? this.system().resolve4(hostname, { ttl: true }) : this.system().resolve6(hostname, { ttl: true })));
  }

  /**
   * The record set and its configured TTL asked straight of the zone's authoritative nameservers: walk the labels
   * upward with resolveNs until an NS set is found (no public-suffix list), resolve the NS names, then query a
   * resolver pointed at them. ttl is null when nothing answered.
   */
  async resolveAuthoritative(hostname: string, type: "A" | "AAAA"): Promise<{ addresses: string[]; ttl: number | null; ns: string[] }> {
    const labels = hostname.split(".");
    let ns: string[] = [];
    for (let i = 0; i <= labels.length - 2 && ns.length === 0; i++) {
      ns = await this.safe(() => this.system().resolveNs(labels.slice(i).join(".")));
    }
    if (ns.length === 0) return { addresses: [], ttl: null, ns: [] };
    const ips: string[] = [];
    for (const n of ns.slice(0, 4)) ips.push(...(await this.nameServerIps(n)));
    if (ips.length === 0) return { addresses: [], ttl: null, ns };
    const r = this.makeResolver(ips.slice(0, 4));
    const rows = await this.safeRows(() => (type === "A" ? r.resolve4(hostname, { ttl: true }) : r.resolve6(hostname, { ttl: true })));
    return { addresses: rows.map((x) => x.address), ttl: rows.length ? Math.min(...rows.map((x) => x.ttl)) : null, ns };
  }

  /**
   * What each of the three big public resolvers and the zone's own nameservers answer for the name, with unknown kept apart from absent:
   * a timeout or a failure is `ok: false`, never an empty answer. Nameserver addresses that are not public are not asked.
   */
  async observe(hostname: string, type: "A" | "AAAA"): Promise<{ public: Record<string, Observed>; authoritative: Observed & { ns: string[] } }> {
    const ask = async (r: Pick<dns.Resolver, "resolve4" | "resolve6">): Promise<Observed> => {
      try {
        return { ok: true, addresses: await (type === "A" ? r.resolve4(hostname) : r.resolve6(hostname)) };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        return code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN" ? { ok: true, addresses: [] } : { ok: false };
      }
    };
    const pub: Record<string, Observed> = {};
    for (const [ip, v6] of Object.entries(PUBLIC_CHECKS)) pub[ip] = await ask(this.makeResolver([ip, v6]));
    let ns: string[] = [];
    const labels = hostname.split(".");
    try {
      for (let i = 0; i <= labels.length - 2 && ns.length === 0; i++) ns = await this.safe(() => this.system().resolveNs(labels.slice(i).join(".")));
    } catch {
      return { public: pub, authoritative: { ok: false, ns: [] } };
    }
    const ips: string[] = [];
    for (const n of ns.slice(0, 4)) ips.push(...(await this.nameServerIps(n).catch(() => [])));
    if (ips.length === 0) return { public: pub, authoritative: { ok: false, ns } };
    const answers = await Promise.all(ips.slice(0, 4).map((ip) => ask(this.makeResolver([ip]))));
    const ok = answers.filter((a): a is { ok: true; addresses: string[] } => a.ok);
    // a nameserver that did not answer is an unknown, never a vote for "no record": the answer is only as good as ALL of them
    return { public: pub, authoritative: ok.length === 0 || ok.length < answers.length ? { ok: false, ns } : { ok: true, addresses: [...new Set(ok.flatMap((a) => a.addresses))], ns } };
  }

  /**
   * Where the name is delegated: the nearest ancestor (the name itself included) that has an NS set in public DNS, and that set. This is the
   * zone whose records the public internet actually reads for the name. A resolver failure is unknown, never "no delegation".
   */
  async delegation(hostname: string): Promise<{ ok: true; apex: string; ns: string[] } | { ok: false }> {
    const labels = hostname.toLowerCase().split(".");
    for (let i = 0; i <= labels.length - 2; i++) {
      const name = labels.slice(i).join(".");
      try {
        const ns = await this.system().resolveNs(name);
        if (ns.length > 0) return { ok: true, apex: name, ns: ns.map((n) => n.toLowerCase().replace(/\.$/, "")) };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOTFOUND" && code !== "ENODATA" && code !== "NXDOMAIN") return { ok: false };
      }
    }
    return { ok: false };
  }

  /** The addresses a nameserver is asked at: its IPv4 ones, or the IPv6 ones when it has no other. */
  private async nameServerIps(name: string): Promise<string[]> {
    const v4 = publicOnly(await this.safe(() => this.system().resolve4(name)));
    return v4.length > 0 ? v4 : publicOnly(await this.safe(() => this.system().resolve6(name)));
  }

  /** What the three big public resolvers answer for the name (A or AAAA). */
  async resolvePublic(hostname: string, type: "A" | "AAAA"): Promise<Record<"1.1.1.1" | "8.8.8.8" | "9.9.9.9", string[]>> {
    const out = { "1.1.1.1": [] as string[], "8.8.8.8": [] as string[], "9.9.9.9": [] as string[] };
    for (const ip of Object.keys(out) as Array<keyof typeof out>) {
      const r = this.makeResolver([ip, PUBLIC_CHECKS[ip]]);
      // A resolver that times out counts as "has not seen the record yet" (the caller retries), never an exception.
      out[ip] = await this.safe(() => (type === "A" ? r.resolve4(hostname) : r.resolve6(hostname))).catch(() => []);
    }
    return out;
  }

  /** The system resolver; on a hosted hub the public ones, so a customer's name is never answered from the hub's own network. */
  private system(): Pick<dns.Resolver, "resolve4" | "resolve6" | "resolveCname" | "resolveCaa" | "resolveNs"> {
    if (!isHostedHub()) return dns;
    const r = new dns.Resolver({ timeout: 4000, tries: 2 });
    r.setServers(PUBLIC_RESOLVERS);
    return r;
  }

  /** Test seam: a Resolver pointed at the given servers. */
  protected makeResolver(servers: string[]): Pick<dns.Resolver, "resolve4" | "resolve6"> {
    const r = new dns.Resolver({ timeout: 4000, tries: 2 });
    r.setServers(servers);
    return r;
  }

  private async safeRows(fn: () => Promise<Array<{ address: string; ttl: number }>>): Promise<Array<{ address: string; ttl: number }>> {
    try {
      return await fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") return [];
      throw e;
    }
  }

  private async safe(fn: () => Promise<string[]>): Promise<string[]> {
    try {
      return await fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") return [];
      throw e;
    }
  }
}
