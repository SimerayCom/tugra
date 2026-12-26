import { Injectable } from "@nestjs/common";
import type { DnsRecord } from "../tunnel/cloudflare-api.client";
import type { DnsProviderClient } from "./dns-provider";

const API_BASE = "https://api.digitalocean.com/v2";
const TIMEOUT_MS = 15_000;
/** The most records the list endpoint gives at once. */
const PER_PAGE = 200;
/** A zone past this many pages is not read in part: an incomplete answer would look like "no such record". */
const MAX_PAGES = 50;
/** DigitalOcean has no automatic TTL; this is the one its own examples and zone files use. */
const DEFAULT_TTL = 1800;
const MIN_TTL = 30;
/** Every domain at DigitalOcean is served from these. */
const NAME_SERVERS = ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"];
/** Types whose value is a name in DNS. */
const NAME_VALUED = new Set(["CNAME", "MX", "NS", "SRV"]);

/** A DigitalOcean API failure. `status` 0 = the request never completed. */
export class DigitalOceanDnsError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DigitalOceanDnsError";
  }
}

interface RawRecord {
  id?: number | string;
  type?: string;
  name?: string;
  data?: string;
  ttl?: number;
  priority?: number | null;
  flags?: number | null;
  tag?: string | null;
}

/**
 * Thin DigitalOcean DNS client. A domain is its own id there, record names are relative to it ("@" for the domain itself) and nothing is ever
 * proxied; all of that is translated here, so callers see whole names and values. The token is passed to each call and never put in a message.
 */
@Injectable()
export class DigitalOceanDnsClient implements DnsProviderClient {
  /** Reading the domains is what every call here needs, so a token that may not do that is no use even if it is a valid one. */
  async verifyToken(token: string): Promise<{ valid: boolean }> {
    try {
      await this.request("GET", "/domains?per_page=1", token);
      return { valid: true };
    } catch (e) {
      if (e instanceof DigitalOceanDnsError && (e.status === 401 || e.status === 403)) return { valid: false };
      throw e;
    }
  }

  /** The domain a hostname lives in, most specific first. 404 when the account has none of them; any other failure is passed on. */
  async findZoneForHostname(token: string, hostname: string): Promise<{ zoneId: string; zoneName: string }> {
    const labels = hostname.trim().toLowerCase().replace(/\.$/, "").replace(/^\*\./, "").split(".").filter(Boolean);
    if (labels.length < 2) throw new DigitalOceanDnsError("invalid hostname for a domain lookup", 400);
    for (let i = 0; i <= labels.length - 2; i++) {
      const candidate = labels.slice(i).join(".");
      if (await this.domainExists(token, candidate)) return { zoneId: candidate, zoneName: candidate };
    }
    throw new DigitalOceanDnsError("this DigitalOcean account has no domain that matches the hostname", 404);
  }

  /** Nothing is proxied at DigitalOcean, so there is no mode to read. */
  async getZoneSslMode(): Promise<string> {
    return "unknown";
  }

  async getZoneInfo(token: string, zoneId: string): Promise<{ name: string; status: string; nameServers: string[] }> {
    if (!(await this.domainExists(token, zoneId))) throw new DigitalOceanDnsError("this DigitalOcean account does not have the domain", 404);
    return { name: zoneId.toLowerCase(), status: "active", nameServers: [...NAME_SERVERS] };
  }

  async listDnsRecords(token: string, zoneId: string, filter?: { name?: string; type?: string }): Promise<DnsRecord[]> {
    const zone = zoneId.toLowerCase();
    const name = filter?.name?.toLowerCase().replace(/\.$/, "");
    if (name !== undefined && name !== zone && !name.endsWith(`.${zone}`)) return [];
    const q = [`per_page=${PER_PAGE}`];
    if (filter?.type) q.push(`type=${encodeURIComponent(filter.type)}`);
    // the name filter is documented for names below the domain only: for the domain itself the records are read and picked here
    if (name !== undefined && name !== zone) q.push(`name=${encodeURIComponent(name)}`);
    const out: DnsRecord[] = [];
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) throw new DigitalOceanDnsError("the domain has too many records to read", 413);
      const r = await this.request<{ domain_records?: RawRecord[]; links?: { pages?: { next?: string } } }>("GET", `/domains/${encodeURIComponent(zone)}/records?${q.join("&")}&page=${page}`, token);
      for (const raw of r?.domain_records ?? []) {
        const rec = toRecord(raw, zone);
        if (rec && (name === undefined || rec.name === name) && (!filter?.type || rec.type === filter.type)) out.push(rec);
      }
      if (!r?.links?.pages?.next) return out;
    }
  }

  async upsertDnsRecord(token: string, zoneId: string, rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number; existingRecordId?: string | null }): Promise<{ recordId: string; action: "created" | "updated" }> {
    const recordId = rec.existingRecordId ?? (await this.listDnsRecords(token, zoneId, { type: rec.type, name: rec.name }))[0]?.id;
    if (!recordId) return { ...(await this.createDnsRecord(token, zoneId, rec)), action: "created" };
    await this.patchDnsRecord(token, zoneId, recordId, { content: rec.content, ...(rec.ttl !== undefined ? { ttl: rec.ttl } : {}), proxied: rec.proxied });
    return { recordId, action: "updated" };
  }

  async createDnsRecord(token: string, zoneId: string, rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number }): Promise<{ recordId: string }> {
    refuseProxied(rec.proxied);
    const zone = zoneId.toLowerCase();
    const r = await this.request<{ domain_record?: RawRecord }>("POST", `/domains/${encodeURIComponent(zone)}/records`, token, {
      type: rec.type,
      name: relativeName(rec.name, zone),
      data: toData(rec.type, rec.content),
      ttl: ttlOf(rec.ttl),
    });
    if (r?.domain_record?.id === undefined) throw new DigitalOceanDnsError("digitalocean did not return a record id", 502);
    return { recordId: String(r.domain_record.id) };
  }

  async patchDnsRecord(token: string, zoneId: string, recordId: string, partial: { content?: string; ttl?: number; proxied?: boolean }): Promise<DnsRecord> {
    refuseProxied(partial.proxied);
    const zone = zoneId.toLowerCase();
    const path = `/domains/${encodeURIComponent(zone)}/records/${encodeURIComponent(recordId)}`;
    // the type is part of every change, and decides how the value is written
    const type = (await this.request<{ domain_record?: RawRecord }>("GET", path, token))?.domain_record?.type;
    if (!type) throw new DigitalOceanDnsError("digitalocean did not return the record", 502);
    const r = await this.request<{ domain_record?: RawRecord }>("PATCH", path, token, {
      type,
      ...(partial.content !== undefined ? { data: toData(type, partial.content) } : {}),
      ...(partial.ttl !== undefined ? { ttl: ttlOf(partial.ttl) } : {}),
    });
    const rec = r?.domain_record ? toRecord(r.domain_record, zone) : null;
    if (!rec) throw new DigitalOceanDnsError("digitalocean did not return the changed record", 502);
    return rec;
  }

  async deleteDnsRecord(token: string, zoneId: string, recordId: string): Promise<void> {
    try {
      await this.request("DELETE", `/domains/${encodeURIComponent(zoneId.toLowerCase())}/records/${encodeURIComponent(recordId)}`, token);
    } catch (e) {
      if (e instanceof DigitalOceanDnsError && e.status === 404) return;
      throw e;
    }
  }

  private async domainExists(token: string, name: string): Promise<boolean> {
    try {
      const r = await this.request<{ domain?: { name?: string } }>("GET", `/domains/${encodeURIComponent(name.toLowerCase())}`, token);
      return r?.domain?.name?.toLowerCase() === name.toLowerCase();
    } catch (e) {
      if (e instanceof DigitalOceanDnsError && e.status === 404) return false;
      throw e;
    }
  }

  private async request<T = unknown>(method: string, path: string, token: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      let res: Awaited<ReturnType<typeof fetch>>;
      try {
        res = await fetch(`${API_BASE}${path}`, {
          method,
          signal: ctrl.signal,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new DigitalOceanDnsError("digitalocean api unreachable", 0); // never the cause: it may carry the request's headers
      }
      if (res.status === 204) return undefined as T;
      const json = (await res.json().catch(() => null)) as { message?: unknown } | null;
      if (!res.ok) {
        const said = typeof json?.message === "string" && json.message ? json.message.split(token).join("***") : null;
        throw new DigitalOceanDnsError(said ? `digitalocean: ${said}` : `digitalocean api error (HTTP ${res.status})`, res.status);
      }
      if (json === null) throw new DigitalOceanDnsError("digitalocean sent an answer that could not be read", 502);
      return json as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

function refuseProxied(proxied: boolean | undefined): void {
  if (proxied) throw new DigitalOceanDnsError("digitalocean cannot proxy a record", 400);
}

/** 1 (or none) asks for the provider's default. */
const ttlOf = (ttl: number | undefined): number => (ttl === undefined || ttl <= 1 ? DEFAULT_TTL : Math.max(MIN_TTL, ttl));

function relativeName(name: string, zone: string): string {
  const n = name.toLowerCase().replace(/\.$/, "");
  if (n === zone) return "@";
  if (!n.endsWith(`.${zone}`)) throw new DigitalOceanDnsError("the record name is outside the domain", 400);
  return n.slice(0, -zone.length - 1);
}

/** A name is written with its closing dot: without one it could be read as a name below the domain. */
const toData = (type: string, content: string): string => (NAME_VALUED.has(type) ? `${content.replace(/\.$/, "")}.` : content);

function toRecord(raw: RawRecord, zone: string): DnsRecord | null {
  if (raw.id === undefined || !raw.type || typeof raw.data !== "string") return null;
  // always relative: "www.example.com" inside example.com is a record of www.example.com.example.com, not of www.example.com
  const label = (raw.name ?? "@").toLowerCase();
  const name = label === "@" || label === "" ? zone : `${label}.${zone}`;
  let content = raw.data;
  if (NAME_VALUED.has(raw.type)) content = content === "@" ? zone : content.replace(/\.$/, "");
  else if (raw.type === "CAA") content = `${raw.flags ?? 0} ${raw.tag ?? ""} "${content.replace(/\.$/, "")}"`;
  return { id: String(raw.id), type: raw.type, name, content, proxied: false, ttl: raw.ttl ?? DEFAULT_TTL, ...(raw.priority != null ? { priority: raw.priority } : {}) };
}
