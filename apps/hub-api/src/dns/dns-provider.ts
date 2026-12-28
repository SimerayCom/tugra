import type { DnsRecord } from "../tunnel/cloudflare-api.client";

/** The DNS providers Tugra can write records at. A credential of any other provider is refused before anything is asked of it. */
export const DNS_PROVIDERS = ["cloudflare", "digitalocean", "contabo"] as const;
export type DnsProviderName = (typeof DNS_PROVIDERS)[number];

export const isDnsProvider = (name: string): name is DnsProviderName => (DNS_PROVIDERS as readonly string[]).includes(name);

/** Those of them a server's proxy can also prove a name at (DNS-01). */
export const isDns01Provider = (name: string): boolean => name === "cloudflare" || name === "digitalocean";

/**
 * What the domain setup, the cutover and the moves ask of a DNS provider. Names are whole hostnames without a trailing dot, `content` is the
 * value as a resolver would show it, and a `ttl` of 1 means "the provider's own default". A failure carries the HTTP `status` (0: no answer);
 * a zone the credential cannot see is a 404.
 */
export interface DnsProviderClient {
  verifyToken(token: string, accountId?: string): Promise<{ valid: boolean }>;
  findZoneForHostname(token: string, hostname: string, accountId?: string | null): Promise<{ zoneId: string; zoneName: string }>;
  /** The mode a proxying provider encrypts the way to the server in; "unknown" where there is no such thing. */
  getZoneSslMode(token: string, zoneId: string): Promise<string>;
  getZoneInfo(token: string, zoneId: string): Promise<{ name: string; status: string; nameServers: string[] }>;
  listDnsRecords(token: string, zoneId: string, filter?: { name?: string; type?: string }): Promise<DnsRecord[]>;
  upsertDnsRecord(token: string, zoneId: string, rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number; existingRecordId?: string | null }): Promise<{ recordId: string; action: "created" | "updated" }>;
  createDnsRecord(token: string, zoneId: string, rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number }): Promise<{ recordId: string }>;
  /** Changes only the fields given. */
  patchDnsRecord(token: string, zoneId: string, recordId: string, partial: { content?: string; ttl?: number; proxied?: boolean }): Promise<DnsRecord>;
  /** A record that is already gone is not a failure. */
  deleteDnsRecord(token: string, zoneId: string, recordId: string): Promise<void>;
}

const bare = (n: string): string => n.toLowerCase().replace(/\.$/, "");

/** Are the nameservers public DNS names for a zone all ones the provider serves it from? Without that its records are not the ones visitors read. */
export function nameServersMatch(zone: readonly string[], published: readonly string[]): boolean {
  const own = new Set(zone.map(bare));
  return published.length > 0 && own.size > 0 && published.every((n) => own.has(bare(n)));
}
