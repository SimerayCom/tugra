import { BadRequestException } from "@nestjs/common";
import type { CryptoService } from "../crypto/crypto.service";
import { isHttpDrainType } from "./log-drain-shape";

/** Custom request headers of an HTTP drain (an API key, a dataset). Values are secrets: they are stored encrypted, never
 *  returned and never part of an error message. */
export type DrainHeaders = Record<string, string>;

export const MAX_DRAIN_HEADERS = 16;
const MAX_NAME = 128;
const MAX_VALUE = 4096;
const MAX_TOTAL = 8192;

const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/; // an RFC 7230 field name
const VALUE = /^[\x20-\x7e]+$/; // printable ASCII: no CR, LF or other control characters
const RESERVED = new Set(["host", "content-length", "content-type", "content-encoding", "transfer-encoding", "connection", "keep-alive", "expect", "te", "trailer", "upgrade"]);

function bad(message: string): never {
  throw new BadRequestException(message);
}

function validate(headers: DrainHeaders): void {
  const names = Object.keys(headers);
  if (names.length > MAX_DRAIN_HEADERS) bad(`at most ${MAX_DRAIN_HEADERS} custom headers`);
  const seen = new Set<string>();
  let total = 0;
  for (const name of names) {
    // an invalid name is not echoed: it may be a value pasted into the wrong box
    if (name.length > MAX_NAME || !TOKEN.test(name)) bad("a header name may only hold letters, digits and !#$%&'*+.^_`|~-");
    const lower = name.toLowerCase();
    if (RESERVED.has(lower) || lower.startsWith("proxy-")) bad(`the header ${name} cannot be set`);
    if (seen.has(lower)) bad(`the header ${name} is given twice`);
    seen.add(lower);
    const value = headers[name];
    if (value.length > MAX_VALUE || !VALUE.test(value)) bad(`header ${name}: the value must be 1-${MAX_VALUE} printable ASCII characters`);
    total += name.length + value.length;
  }
  if (total > MAX_TOTAL) bad(`custom headers may hold at most ${MAX_TOTAL} characters together`);
}

/** The stored headers, or null when there are none or the ciphertext cannot be read. */
export function readHeaders(crypto: CryptoService, enc: string | null | undefined): DrainHeaders | null {
  if (!enc) return null;
  try {
    const v: unknown = JSON.parse(crypto.decrypt(enc));
    return v && typeof v === "object" ? (v as DrainHeaders) : null;
  } catch {
    return null;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * The `headersEnc` to write for a create or an edit: a string, null (clear) or undefined (leave the stored one).
 * `input` undefined keeps the stored set; null or {} clears it; an object replaces it, where an empty value keeps the
 * stored value of that name. Stored values never follow the drain to another origin: those have to be typed again.
 */
/** AWS's own CloudWatch endpoints: a drain that follows its region, or gives up a custom endpoint, keeps its key at AWS. */
const AWS_LOGS_RE = /^https:\/\/logs\.[a-z0-9-]+\.amazonaws\.com(\.cn)?(:443)?$/;

/** Where a token is sent. Only http(s) has an origin: every `tcp://` or `tls://` address reads as "null", so those are compared whole. */
function destinationOf(endpoint: string): string {
  const origin = originOf(endpoint);
  return origin === "" || origin === "null" ? endpoint.trim().toLowerCase() : origin;
}

/** A stored token goes only to the host it was entered for: whoever may change the address must not be able to have it sent to their own. */
export function assertTokenStays(a: { kept: boolean; storedEndpoint: string; endpoint: string }): void {
  const to = destinationOf(a.endpoint);
  if (!a.kept || to === destinationOf(a.storedEndpoint) || AWS_LOGS_RE.test(to)) return;
  bad("the drain points at another host: enter the token again, or remove it");
}

export function headersWrite(
  crypto: CryptoService,
  a: {
    input: Record<string, string> | null | undefined;
    storedEnc?: string | null;
    storedEndpoint?: string;
    type: string;
    endpoint: string;
    hasToken: boolean;
  },
): string | null | undefined {
  const http = isHttpDrainType(a.type);
  if (!http && a.input && Object.keys(a.input).length > 0) bad("custom headers apply to http, loki, datadog and otlp drains only");
  if (!http) return a.storedEnc ? null : undefined;

  const moved = a.storedEndpoint !== undefined && originOf(a.endpoint) !== originOf(a.storedEndpoint);
  const reenter = () => bad("the drain points at another host: enter the custom header values again, or remove the headers");
  if (a.input === null || (a.input && Object.keys(a.input).length === 0)) return a.storedEnc ? null : undefined;

  const stored = readHeaders(crypto, a.storedEnc);
  let next: DrainHeaders | null = stored;
  if (a.input === undefined) {
    if (a.storedEnc && moved) reenter();
  } else {
    const byName = new Map(Object.entries(stored ?? {}).map(([n, v]) => [n.toLowerCase(), v]));
    next = Object.fromEntries(
      Object.entries(a.input).map(([name, value]) => {
        const v = value.trim();
        if (v !== "") return [name, v];
        if (moved) reenter();
        const kept = byName.get(name.toLowerCase());
        if (kept === undefined) bad("a new header needs a value");
        return [name, kept];
      }),
    );
    validate(next);
  }
  if (next && a.hasToken) {
    const own = a.type.toLowerCase() === "datadog" ? "dd-api-key" : "authorization";
    if (Object.keys(next).some((n) => n.toLowerCase() === own)) bad(`the token already sets the ${own} header: remove one of the two`);
  }
  return a.input === undefined ? undefined : crypto.encrypt(JSON.stringify(next));
}
