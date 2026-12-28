import { z } from "zod";
import { guardedRecord } from "../common/zod-record";
import { isValidCron } from "../common/cron";
import { isPctMetric, validResolver } from "./checkers";
import { MAX_JOB_SECONDS, MIN_EVERY_SEC, MIN_GRACE_SEC, isTimeZone } from "./job-ping";
import { MAX_POINTS } from "./points/target";

export const METRIC_KINDS = ["DISK", "CPU", "MEM", "LOAD1", "LOAD5", "LOAD15", "TEMP", "NET"] as const;

export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export const DNS_RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "NS", "TXT", "SRV", "CAA", "PTR"] as const;

// Request headers a monitor may send. Framing / hop-by-hop headers are refused (a user Content-Length or
// Transfer-Encoding would desync the request); everything else, including Host and Authorization, is the user's call.
const BLOCKED_HEADERS = new Set(["content-length", "transfer-encoding", "connection"]);
const HeaderName = z.string().regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, "invalid header name").max(128);
const HeaderValue = z.string().regex(/^[^\r\n]*$/, "header value may not contain CR/LF").max(4096);
export const MonitorHeadersSchema = guardedRecord(HeaderName, HeaderValue)
  .refine((h) => !Object.keys(h).some((k) => BLOCKED_HEADERS.has(k.toLowerCase())), "cannot set a framing header")
  .refine((h) => Object.keys(h).length <= 50, "too many headers");

/** "200", "200-299" — an accepted HTTP status code or range. */
export const StatusRangeSchema = z.string().regex(/^[1-5]\d{2}(-[1-5]\d{2})?$/, "use 200 or 200-299");

/** Options shared by create and update (all optional). */
const optionsShape = {
  method: z.enum(HTTP_METHODS).optional(),
  keyword: z.string().min(1).max(1024).optional(),
  keywordInvert: z.boolean().optional(),
  acceptedStatus: z.array(StatusRangeSchema).max(32).optional(),
  // Request headers / basic auth / body are stored encrypted (they usually carry credentials).
  headers: MonitorHeadersSchema.optional(),
  basicAuth: z.object({ user: z.string().max(256), pass: z.string().max(1024) }).optional(),
  body: z.string().max(65536).optional(),
  ignoreTls: z.boolean().optional(),
  maxRedirects: z.number().int().min(0).max(20).optional(),
  upsideDown: z.boolean().optional(),
  dnsRecordType: z.enum(DNS_RECORD_TYPES).optional(),
  dnsServer: z.string().max(128).refine(validResolver, "use an IP address, optionally with a port").optional(),
  dnsExpect: z.string().min(1).max(512).optional(),
  /** HTTP and TCP: servers of the team the address is also checked from. It is down when more than half of the places that can look say so. */
  probeServerIds: z.array(z.string().min(1)).max(MAX_POINTS).optional(),
};

/** Who else is told while nobody acknowledges an outage: each channel once, `afterMin` minutes after the first alert. */
const escalation = z
  .array(z.object({ channelId: z.string().min(1), afterMin: z.number().int().min(1).max(7 * 24 * 60) }))
  .max(5)
  .refine((l) => new Set(l.map((s) => s.channelId)).size === l.length, "a channel can only be listed once");

/** When a scheduled job (type HEARTBEAT) is expected to ping. */
const jobShape = {
  /** Expect a ping this often, in seconds; or give `cron`. */
  everySec: z.number().int().min(MIN_EVERY_SEC).max(MAX_JOB_SECONDS).optional(),
  /** Expect a ping at the times of this cron expression (five fields), read in `timezone`. */
  cron: z
    .string()
    .trim()
    .max(120)
    .refine((c) => c.split(/\s+/).length === 5 && isValidCron(c), "use a cron expression with five fields")
    .optional(),
  timezone: z.string().max(64).refine(isTimeZone, "unknown time zone").optional(),
  /** How late a ping may be before the monitor goes down, in seconds. */
  graceSec: z.number().int().min(MIN_GRACE_SEC).max(MAX_JOB_SECONDS).optional(),
};

export const CreateMonitorSchema = z
  .object({
    name: z.string().min(1),
    /** HEARTBEAT waits for pings from a scheduled job; every other type goes and checks. */
    type: z.enum(["HTTP", "TCP", "METRIC", "KEYWORD", "PING", "DNS", "HEARTBEAT"]),
    target: z.string().min(1).optional(),
    serverId: z.string().min(1).optional(),
    metric: z.enum(METRIC_KINDS).optional(),
    thresholdPct: z.number().int().min(1).max(100).optional(),
    /** DISK/CPU/MEM: warn once when usage reaches this %, before the limit. */
    warnPct: z.number().int().min(1).max(99).nullable().optional(),
    /** Limit for the absolute-unit kinds: load average, temperature in °C, bandwidth in MB/s. */
    thresholdValue: z.number().positive().max(100_000).optional(),
    teamId: z.string().min(1),
    intervalSec: z.number().int().min(10).optional(),
    retries: z.number().int().min(0).optional(),
    /** Consecutive good checks that confirm a recovery (DOWN → UP); default 2. */
    recoveryChecks: z.number().int().min(1).max(10).optional(),
    timeoutMs: z.number().int().min(1000).optional(),
    resendEvery: z.number().int().min(0).optional(),
    channelIds: z.array(z.string()).optional(),
    escalation: escalation.optional(),
    enabled: z.boolean().optional(),
    ...optionsShape,
    ...jobShape,
  })
  .refine((d) => d.type !== "HEARTBEAT" || (d.everySec != null) !== (d.cron != null), { message: "HEARTBEAT needs everySec or cron", path: ["everySec"] })
  .refine(
    (d) =>
      d.type === "HEARTBEAT" ||
      (d.type === "METRIC"
        ? !!d.serverId && !!d.metric && (isPctMetric(d.metric) ? d.thresholdPct != null : d.thresholdValue != null)
        : !!d.target),
    {
      message:
        "HTTP/TCP/KEYWORD/PING/DNS need target; METRIC needs serverId, metric and a threshold (thresholdPct for DISK/CPU/MEM, thresholdValue otherwise)",
      path: ["type"],
    },
  )
  .refine((d) => d.type !== "KEYWORD" || !!d.keyword, { message: "KEYWORD needs a keyword", path: ["keyword"] });
export type CreateMonitorInput = z.infer<typeof CreateMonitorSchema>;

export const UpdateMonitorSchema = z.object({
  name: z.string().min(1).optional(),
  /** New address of an HTTP/TCP/KEYWORD/PING/DNS monitor. Not for a metric monitor or the monitor Tugra made for an app. */
  target: z.string().min(1).max(2048).optional(),
  intervalSec: z.number().int().min(10).optional(),
  retries: z.number().int().min(0).optional(),
  recoveryChecks: z.number().int().min(1).max(10).optional(),
  timeoutMs: z.number().int().min(1000).optional(),
  resendEvery: z.number().int().min(0).optional(),
  /** New limit of a metric monitor: thresholdPct for DISK/CPU/MEM, thresholdValue for the rest. */
  thresholdPct: z.number().int().min(1).max(100).optional(),
  /** DISK/CPU/MEM: warn once when usage reaches this %, before the limit; null = no warning. */
  warnPct: z.number().int().min(1).max(99).nullable().optional(),
  thresholdValue: z.number().positive().max(100_000).optional(),
  enabled: z.boolean().optional(),
  channelIds: z.array(z.string()).optional(),
  escalation: escalation.optional(),
  ...optionsShape,
  ...jobShape,
});
export type UpdateMonitorInput = z.infer<typeof UpdateMonitorSchema>;

// Set the same notification channels on many monitors at once (fleet alert op).
// Each monitor receives only the channels that belong to its own team.
export const BulkMonitorChannelsSchema = z.object({
  monitorIds: z.array(z.string().min(1)).min(1),
  channelIds: z.array(z.string().min(1)).min(1),
});
export type BulkMonitorChannelsInput = z.infer<typeof BulkMonitorChannelsSchema>;
