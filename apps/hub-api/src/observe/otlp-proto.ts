/**
 * Reads the protobuf form of OTLP (what most OpenTelemetry SDKs send by default) into the shape of its JSON form, so there is one reader for
 * both. Only the fields Tugra keeps are listed; every other field is skipped. The numbers are those of the published OpenTelemetry protocol.
 */
export class OtlpFormatError extends Error {}
/** More in one request than is taken: the sender has to send smaller batches. */
export class OtlpTooMuchError extends Error {}

type Kind = "string" | "hex" | "bool" | "varint" | "fixed64" | "sfixed64" | "double" | "message";
interface Field {
  name: string;
  kind: Kind;
  many?: boolean;
  of?: () => Schema;
}
type Schema = Record<number, Field>;

const str = (name: string): Field => ({ name, kind: "string" });
const one = (name: string, of: () => Schema): Field => ({ name, kind: "message", of });
const many = (name: string, of: () => Schema): Field => ({ name, kind: "message", many: true, of });

const ANY_VALUE: Schema = {
  1: str("stringValue"),
  2: { name: "boolValue", kind: "bool" },
  3: { name: "intValue", kind: "varint" },
  4: { name: "doubleValue", kind: "double" },
  5: one("arrayValue", () => ({ 1: many("values", () => ANY_VALUE) })),
  6: one("kvlistValue", () => ({ 1: many("values", () => KEY_VALUE) })),
};
const KEY_VALUE: Schema = { 1: str("key"), 2: one("value", () => ANY_VALUE) };
const attributes = many("attributes", () => KEY_VALUE);
const RESOURCE: Schema = { 1: attributes };

const SPAN: Schema = {
  1: { name: "traceId", kind: "hex" },
  2: { name: "spanId", kind: "hex" },
  4: { name: "parentSpanId", kind: "hex" },
  5: str("name"),
  6: { name: "kind", kind: "varint" },
  7: { name: "startTimeUnixNano", kind: "fixed64" },
  8: { name: "endTimeUnixNano", kind: "fixed64" },
  9: attributes,
  11: many("events", () => ({ 1: { name: "timeUnixNano", kind: "fixed64" }, 2: str("name"), 3: attributes })),
  15: one("status", () => ({ 2: str("message"), 3: { name: "code", kind: "varint" } })),
};
const LOG_RECORD: Schema = {
  1: { name: "timeUnixNano", kind: "fixed64" },
  2: { name: "severityNumber", kind: "varint" },
  3: str("severityText"),
  5: one("body", () => ANY_VALUE),
  6: attributes,
  9: { name: "traceId", kind: "hex" },
  10: { name: "spanId", kind: "hex" },
  11: { name: "observedTimeUnixNano", kind: "fixed64" },
};
const NUMBER_POINT: Schema = {
  3: { name: "timeUnixNano", kind: "fixed64" },
  4: { name: "asDouble", kind: "double" },
  6: { name: "asInt", kind: "sfixed64" },
  7: attributes,
};
const HISTOGRAM_POINT: Schema = {
  3: { name: "timeUnixNano", kind: "fixed64" },
  4: { name: "count", kind: "fixed64" },
  5: { name: "sum", kind: "double" },
  9: attributes,
};
const EXPONENTIAL_POINT: Schema = {
  1: attributes,
  3: { name: "timeUnixNano", kind: "fixed64" },
  4: { name: "count", kind: "fixed64" },
  5: { name: "sum", kind: "double" },
};
const SUMMARY_POINT: Schema = {
  3: { name: "timeUnixNano", kind: "fixed64" },
  4: { name: "count", kind: "fixed64" },
  5: { name: "sum", kind: "double" },
  7: attributes,
};
const temporality: Field = { name: "aggregationTemporality", kind: "varint" };
const METRIC: Schema = {
  1: str("name"),
  3: str("unit"),
  5: one("gauge", () => ({ 1: many("dataPoints", () => NUMBER_POINT) })),
  7: one("sum", () => ({ 1: many("dataPoints", () => NUMBER_POINT), 2: temporality, 3: { name: "isMonotonic", kind: "bool" } })),
  9: one("histogram", () => ({ 1: many("dataPoints", () => HISTOGRAM_POINT), 2: temporality })),
  10: one("exponentialHistogram", () => ({ 1: many("dataPoints", () => EXPONENTIAL_POINT), 2: temporality })),
  11: one("summary", () => ({ 1: many("dataPoints", () => SUMMARY_POINT) })),
};

const perResource = (outer: string, inner: string, items: string, of: Schema): Schema => ({
  1: many(outer, () => ({ 1: one("resource", () => RESOURCE), 2: many(inner, () => ({ 2: many(items, () => of) })) })),
});
const REQUESTS = {
  traces: perResource("resourceSpans", "scopeSpans", "spans", SPAN),
  logs: perResource("resourceLogs", "scopeLogs", "logRecords", LOG_RECORD),
  metrics: perResource("resourceMetrics", "scopeMetrics", "metrics", METRIC),
} as const;

/** A few bytes can announce an object, so the number of objects is limited and not only the size of the body. */
const MAX_MESSAGES = 400_000;
const MAX_DEPTH = 24;

/** The same for JSON. Higher, because brackets inside a text count as well. */
const MAX_BRACKETS = 1_000_000;

export function parseOtlpJson(buf: Buffer): unknown {
  let left = MAX_BRACKETS;
  for (const b of buf) if ((b === 0x7b || b === 0x5b) && --left < 0) throw new OtlpTooMuchError("too many items in one request");
  return JSON.parse(buf.toString("utf8"));
}

export function decodeOtlpProto(signal: keyof typeof REQUESTS, buf: Buffer): Record<string, unknown> {
  const budget = { left: MAX_MESSAGES };
  return message(buf, 0, buf.length, REQUESTS[signal], 0, budget);
}

function message(buf: Buffer, from: number, to: number, schema: Schema, depth: number, budget: { left: number }): Record<string, unknown> {
  if (depth > MAX_DEPTH) throw new OtlpFormatError("nested too deeply");
  if (--budget.left < 0) throw new OtlpTooMuchError("too many items in one request");
  const out: Record<string, unknown> = {};
  let at = from;

  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (at >= to) throw new OtlpFormatError("the message ends in the middle of a field");
      const b = buf[at++]!;
      value |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return BigInt.asUintN(64, value);
    }
    throw new OtlpFormatError("bad number");
  };
  const take = (n: number): number => {
    if (n < 0 || at + n > to) throw new OtlpFormatError("the message ends in the middle of a field");
    const start = at;
    at += n;
    return start;
  };

  while (at < to) {
    const tag = Number(varint());
    const field = schema[Math.floor(tag / 8)];
    let value: unknown;
    switch (tag & 7) {
      case 0: {
        const v = varint();
        if (field?.kind === "varint") value = Number(BigInt.asIntN(64, v));
        else if (field?.kind === "bool") value = v !== 0n;
        break;
      }
      case 1: {
        const start = take(8);
        if (field?.kind === "fixed64") value = buf.readBigUInt64LE(start);
        else if (field?.kind === "sfixed64") value = Number(buf.readBigInt64LE(start));
        else if (field?.kind === "double") value = buf.readDoubleLE(start);
        break;
      }
      case 2: {
        const length = Number(varint());
        const start = take(length);
        if (field?.kind === "string") value = buf.toString("utf8", start, start + length);
        else if (field?.kind === "hex") value = buf.toString("hex", start, start + length);
        else if (field?.kind === "message") value = message(buf, start, start + length, field.of!(), depth + 1, budget);
        break;
      }
      case 5:
        take(4);
        break;
      default:
        throw new OtlpFormatError("not a protobuf message");
    }
    if (!field || value === undefined) continue;
    if (field.many) ((out[field.name] ??= []) as unknown[]).push(value);
    else out[field.name] = value;
  }
  return out;
}
