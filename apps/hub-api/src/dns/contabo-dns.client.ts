import { Injectable } from "@nestjs/common";
import { ContaboApiClient, ContaboApiError } from "../cloud/providers/contabo.client";
import type { DnsRecord } from "../tunnel/cloudflare-api.client";
import type { DnsProviderClient } from "./dns-provider";

/** A zone past this many pages is not read in part: an incomplete answer would look like "no such record". */
const MAX_PAGES = 50;
/** Contabo has no automatic TTL and wants one with every record. */
const DEFAULT_TTL = 3600;
/** Every zone at Contabo is served from these (contabo.com/blog/kb/103000268854). */
const NAME_SERVERS = ["ns1.contabo.net", "ns2.contabo.net", "ns3.contabo.net"];
/** Types whose value is a name in DNS. */
const NAME_VALUED = new Set(["CNAME", "MX", "NS", "SRV"]);

interface RawRecord {
  recordId?: number | string;
  type?: string;
  name?: string;
  data?: string;
  ttl?: number;
  prio?: number | null;
  port?: number | null;
  weight?: number | null;
  flag?: number | null;
  tag?: string | null;
}

/**
 * Contabo DNS client. A zone is its own id there and nothing is ever proxied. The credential is the JSON of the four values its API signs in
 * with (ContaboLogin), passed to each call; signing in, time limits and what a message may carry are ContaboApiClient's.
 */
@Injectable()
export class ContaboDnsClient implements DnsProviderClient {
  constructor(private readonly api: ContaboApiClient = new ContaboApiClient()) {}

  /** Reading the zones is what every call here needs, so a login that may not do that is no use even if it is a valid one. */
  async verifyToken(credential: string): Promise<{ valid: boolean }> {
    try {
      await this.api.request("GET", "/dns/zones?page=1&size=1", credential);
      return { valid: true };
    } catch (e) {
      if (e instanceof ContaboApiError && (e.status === 401 || e.status === 403)) return { valid: false };
      throw e;
    }
  }

  /** The zone a hostname lives in, most specific first. 404 when the account has none of them; any other failure is passed on. */
  async findZoneForHostname(credential: string, hostname: string): Promise<{ zoneId: string; zoneName: string }> {
    const labels = bare(hostname.trim()).replace(/^\*\./, "").split(".").filter(Boolean);
    if (labels.length < 2) throw new ContaboApiError("invalid hostname for a zone lookup", 400);
    for (let i = 0; i <= labels.length - 2; i++) {
      const candidate = labels.slice(i).join(".");
      if (await this.zoneExists(credential, candidate)) return { zoneId: candidate, zoneName: candidate };
    }
    throw new ContaboApiError("this Contabo account has no DNS zone that matches the hostname", 404);
  }

  /** Nothing is proxied at Contabo, so there is no mode to read. */
  async getZoneSslMode(): Promise<string> {
    return "unknown";
  }

  async getZoneInfo(credential: string, zoneId: string): Promise<{ name: string; status: string; nameServers: string[] }> {
    if (!(await this.zoneExists(credential, zoneId))) throw new ContaboApiError("this Contabo account does not have the DNS zone", 404);
    return { name: bare(zoneId), status: "active", nameServers: [...NAME_SERVERS] };
  }

  async listDnsRecords(credential: string, zoneId: string, filter?: { name?: string; type?: string }): Promise<DnsRecord[]> {
    const zone = bare(zoneId);
    const name = filter?.name === undefined ? undefined : bare(filter.name);
    return (await this.records(credential, zone))
      .map((raw) => toRecord(raw, zone))
      .filter((r): r is DnsRecord => r !== null && (name === undefined || r.name === name) && (!filter?.type || r.type === filter.type));
  }

  async upsertDnsRecord(credential: string, zoneId: string, rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number; existingRecordId?: string | null }): Promise<{ recordId: string; action: "created" | "updated" }> {
    const recordId = rec.existingRecordId ?? (await this.listDnsRecords(credential, zoneId, { type: rec.type, name: rec.name }))[0]?.id;
    if (!recordId) return { ...(await this.createDnsRecord(credential, zoneId, rec)), action: "created" };
    await this.patchDnsRecord(credential, zoneId, recordId, { content: rec.content, ...(rec.ttl !== undefined ? { ttl: rec.ttl } : {}), proxied: rec.proxied });
    return { recordId, action: "updated" };
  }

  async createDnsRecord(credential: string, zoneId: string, rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number }): Promise<{ recordId: string }> {
    refuseProxied(rec.proxied);
    const zone = bare(zoneId);
    const label = relativeName(rec.name, zone);
    const r = await this.api.request<{ data?: RawRecord[] }>("POST", recordsPath(zone), credential, {
      ...(label ? { name: label } : {}), // none: the zone itself
      type: rec.type,
      ttl: ttlOf(rec.ttl),
      prio: 0,
      data: toData(rec.type, rec.content),
    });
    const id = r?.data?.[0]?.recordId;
    if (id === undefined) throw new ContaboApiError("contabo did not return a record id", 502);
    return { recordId: String(id) };
  }

  /** Contabo replaces a record as a whole, so what is not to change is read first and sent back. */
  async patchDnsRecord(credential: string, zoneId: string, recordId: string, partial: { content?: string; ttl?: number; proxied?: boolean }): Promise<DnsRecord> {
    refuseProxied(partial.proxied);
    const zone = bare(zoneId);
    const old = (await this.records(credential, zone)).find((r) => String(r.recordId) === recordId);
    const before = old && toRecord(old, zone);
    if (!old || !before) throw new ContaboApiError("contabo does not have the DNS record", 404);
    const extra = Object.fromEntries((["port", "weight", "flag", "tag"] as const).flatMap((k) => (old[k] == null || old[k] === "" ? [] : [[k, old[k]]])));
    const ttl = partial.ttl !== undefined ? ttlOf(partial.ttl) : before.ttl ?? DEFAULT_TTL;
    await this.api.request("PATCH", `${recordsPath(zone)}/${recordPath(recordId)}`, credential, {
      type: before.type,
      ttl,
      prio: old.prio ?? 0,
      data: partial.content !== undefined ? toData(before.type, partial.content) : old.data,
      ...extra,
    });
    return { ...before, content: partial.content ?? before.content, ttl };
  }

  async deleteDnsRecord(credential: string, zoneId: string, recordId: string): Promise<void> {
    try {
      await this.api.request("DELETE", `${recordsPath(bare(zoneId))}/${recordPath(recordId)}`, credential);
    } catch (e) {
      if (e instanceof ContaboApiError && e.status === 404) return;
      throw e;
    }
  }

  private records(credential: string, zone: string): Promise<RawRecord[]> {
    return this.api.pages<RawRecord>(recordsPath(zone), credential, { maxPages: MAX_PAGES, whole: true });
  }

  /** The list is searched instead of asking for the zone itself: it answers a name the account does not have with an empty page. */
  private async zoneExists(credential: string, name: string): Promise<boolean> {
    const zone = zoneName(name);
    const rows = await this.api.pages<{ zoneName?: string }>("/dns/zones", credential, { query: `zoneName=${zone}`, whole: true });
    return rows.some((z) => typeof z?.zoneName === "string" && bare(z.zoneName) === zone);
  }
}

const bare = (name: string): string => name.toLowerCase().replace(/\.$/, "");

/** A zone name goes into a URL path: nothing but a DNS name gets there. */
function zoneName(name: string): string {
  const zone = bare(name);
  if (zone.length > 253 || !/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(zone)) throw new ContaboApiError("invalid DNS zone name", 422);
  return zone;
}

const recordsPath = (zone: string): string => `/dns/zones/${zoneName(zone)}/records`;

function recordPath(id: string): string {
  if (!/^\d{1,19}$/.test(id)) throw new ContaboApiError("invalid contabo record id", 422);
  return id;
}

function refuseProxied(proxied: boolean | undefined): void {
  if (proxied) throw new ContaboApiError("contabo cannot proxy a record", 400);
}

/** 1 (or none) asks for the provider's default. */
const ttlOf = (ttl: number | undefined): number => (ttl === undefined || ttl <= 1 ? DEFAULT_TTL : ttl);

/** The name below the zone; empty for the zone itself. */
function relativeName(name: string, zone: string): string {
  const n = bare(name);
  if (n === zone) return "";
  if (!n.endsWith(`.${zone}`)) throw new ContaboApiError("the record name is outside the zone", 400);
  return n.slice(0, -zone.length - 1);
}

/** A name is written with its closing dot: without one it could be read as a name below the zone. */
const toData = (type: string, content: string): string => (NAME_VALUED.has(type) ? `${content.replace(/\.$/, "")}.` : content);

function toRecord(raw: RawRecord, zone: string): DnsRecord | null {
  if (raw?.recordId === undefined || typeof raw.type !== "string" || !raw.type || typeof raw.data !== "string") return null;
  // Contabo documents the zone's own records under the whole name and new ones by the name below it, so both are understood
  const label = bare(raw.name ?? "");
  const name = label === "" || label === "@" || label === zone ? zone : label.endsWith(`.${zone}`) ? label : `${label}.${zone}`;
  let content = raw.data;
  if (NAME_VALUED.has(raw.type)) content = content === "@" ? zone : content.replace(/\.$/, "");
  else if (raw.type === "CAA") content = `${raw.flag ?? 0} ${raw.tag ?? ""} "${content.replace(/^"|"$/g, "")}"`;
  return { id: String(raw.recordId), type: raw.type, name, content, proxied: false, ttl: raw.ttl ?? DEFAULT_TTL, ...(raw.type === "MX" || raw.type === "SRV" ? { priority: raw.prio ?? 0 } : {}) };
}
