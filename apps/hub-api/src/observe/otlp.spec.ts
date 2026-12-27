import { OtlpTooMuchError, decodeOtlpProto, parseOtlpJson } from "./otlp-proto";
import { MAX_ITEMS, MAX_POINTS, levelOf, readLogs, readMetrics, readSpans } from "./otlp";

const NOW = 1_800_000_000_000;
const NS = BigInt(NOW) * 1_000_000n;

// a few lines of protobuf writing, enough to say what an SDK would send
const varint = (n: bigint): Buffer => {
  const out: number[] = [];
  let left = BigInt.asUintN(64, n);
  while (left > 127n) {
    out.push(Number(left & 127n) | 128);
    left >>= 7n;
  }
  out.push(Number(left));
  return Buffer.from(out);
};
const num = (field: number, n: number | bigint): Buffer => Buffer.concat([varint(BigInt(field * 8)), varint(BigInt(n))]);
const bytes = (field: number, ...parts: (Buffer | string)[]): Buffer => {
  const body = Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p)));
  return Buffer.concat([varint(BigInt(field * 8 + 2)), varint(BigInt(body.length)), body]);
};
const eight = (field: number, write: (b: Buffer) => void): Buffer => {
  const b = Buffer.alloc(8);
  write(b);
  return Buffer.concat([varint(BigInt(field * 8 + 1)), b]);
};
const fixed = (field: number, n: bigint): Buffer => eight(field, (b) => b.writeBigUInt64LE(n));
const double = (field: number, n: number): Buffer => eight(field, (b) => b.writeDoubleLE(n));
const attr = (key: string, value: Buffer): Buffer => Buffer.concat([bytes(1, key), bytes(2, value)]);
const request = (item: Buffer, service = "api"): Buffer => bytes(1, bytes(1, bytes(1, attr("service.name", bytes(1, service)))), bytes(2, bytes(2, item)));

describe("OTLP as protobuf", () => {
  it("reads a span with its attributes, event and status", () => {
    const span = Buffer.concat([
      bytes(1, Buffer.alloc(16, 0xab)), bytes(2, Buffer.alloc(8, 0xcd)), bytes(4, Buffer.alloc(8, 0xef)), bytes(5, "GET /orders"), num(6, 2), fixed(7, NS), fixed(8, NS + 1_500_000n),
      bytes(9, attr("http.status_code", num(3, 500))), bytes(9, attr("ok", num(2, 0))), bytes(9, attr("ratio", double(4, 0.5))),
      bytes(11, fixed(1, NS + 1_000_000n), bytes(2, "exception"), bytes(3, attr("exception.type", bytes(1, "Error")))),
      bytes(15, bytes(2, "boom"), num(3, 2)), num(99, 7), bytes(98, "a field of a later version"),
    ]);
    expect(readSpans(decodeOtlpProto("traces", request(span)), "shop", NOW)).toEqual([
      { t: NOW, d: 1.5, tr: "ab".repeat(16), sp: "cd".repeat(8), ps: "ef".repeat(8), n: "GET /orders", k: 2, s: "api", e: 1, m: "boom", a: { "http.status_code": 500, ok: false, ratio: 0.5 }, ev: [{ t: NOW + 1, n: "exception", a: { "exception.type": "Error" } }] },
    ]);
  });

  it("reads a negative number, a list and a map", () => {
    const list = bytes(5, bytes(1, bytes(1, "a")), bytes(1, num(3, 2)));
    const map = bytes(6, bytes(1, attr("k", bytes(1, "v"))));
    const log = Buffer.concat([fixed(11, NS), num(2, 17), bytes(5, map), bytes(6, attr("n", num(3, -5n))), bytes(6, attr("l", list))]);
    expect(readLogs(decodeOtlpProto("logs", request(log)), "shop", NOW)).toEqual([{ t: NOW, s: "api", l: "error", m: '{"k":"v"}', a: { n: -5, l: '["a",2]' } }]);
  });

  it("reads the points of a counter and a histogram", () => {
    const sum = Buffer.concat([bytes(1, "requests"), bytes(3, "1"), bytes(7, bytes(1, fixed(3, NS), eight(6, (b) => b.writeBigInt64LE(-3n))), num(2, 1), num(3, 1))]);
    const histogram = Buffer.concat([bytes(1, "duration"), bytes(3, "ms"), bytes(9, bytes(1, fixed(3, NS), fixed(4, 4n), double(5, 100)), num(2, 2))]);
    const read = (m: Buffer) => readMetrics(decodeOtlpProto("metrics", request(m)), "shop", NOW, () => "series");
    expect(read(sum)).toEqual([{ t: NOW, s: "api", n: "requests", u: "1", y: "counter", dl: 1, v: -3, i: "series" }]);
    expect(read(histogram)).toEqual([{ t: NOW, s: "api", n: "duration", u: "ms", y: "distribution", v: 100, c: 4, i: "series" }]);
  });

  it("refuses what is cut off, is not protobuf, or nests without end", () => {
    const whole = request(bytes(5, "x"));
    expect(() => decodeOtlpProto("traces", whole.subarray(0, whole.length - 1))).toThrow("ends in the middle");
    expect(() => decodeOtlpProto("traces", Buffer.from('{"resourceSpans":[]}'))).toThrow();
    let deep = bytes(1, "end");
    for (let i = 0; i < 40; i++) deep = bytes(5, bytes(1, deep));
    expect(() => decodeOtlpProto("logs", request(bytes(5, deep)))).toThrow("nested too deeply");
  });
});

describe("what one request may hold", () => {
  const all = (list: object[]) => ({ resourceMetrics: [{ scopeMetrics: [{ metrics: list }] }] });
  const metrics = (...list: object[]) => all(list);
  const points = (n: number) => Array.from({ length: n }, () => ({ asInt: "1" }));
  const read = (body: unknown) => {
    const digest = jest.fn(() => "series");
    let out: unknown;
    try {
      out = readMetrics(body, "shop", NOW, digest).length;
    } catch (e) {
      out = e;
    }
    return { out, made: digest.mock.calls.length };
  };

  it("counts the points of a metric, of every kind, and makes nothing of a request with too many", () => {
    for (const kind of ["gauge", "sum", "histogram", "exponentialHistogram", "summary"]) expect(read(metrics({ name: "m", [kind]: { dataPoints: points(MAX_POINTS + 1) } }))).toEqual({ out: expect.any(OtlpTooMuchError), made: 0 });
    const half = points(MAX_POINTS / 2 + 1);
    expect(read(metrics({ name: "a", gauge: { dataPoints: half } }, { name: "b", sum: { dataPoints: half } }))).toEqual({ out: expect.any(OtlpTooMuchError), made: 0 });
    expect(read(metrics({ name: "a", gauge: { dataPoints: half }, sum: { dataPoints: half } }))).toEqual({ out: expect.any(OtlpTooMuchError), made: 0 });
    expect(read(metrics({ name: "m", gauge: { dataPoints: points(MAX_POINTS) } }))).toEqual({ out: MAX_POINTS, made: MAX_POINTS });
  });

  it("the same as protobuf", () => {
    const point = bytes(1, num(99, 1));
    const metric = (n: number) => request(Buffer.concat([bytes(1, "m"), bytes(5, Buffer.concat(Array.from({ length: n }, () => point)))]));
    expect(read(decodeOtlpProto("metrics", metric(MAX_POINTS + 1)))).toEqual({ out: expect.any(OtlpTooMuchError), made: 0 });
  });

  it("spans, log lines and metrics without points count one each; nothing is left out silently", () => {
    const many = Array.from({ length: MAX_ITEMS + 1 }, () => ({}));
    expect(() => readSpans({ resourceSpans: [{ scopeSpans: [{ spans: many }] }] }, "shop", NOW)).toThrow(OtlpTooMuchError);
    expect(() => readLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: many }] }] }, "shop", NOW)).toThrow(OtlpTooMuchError);
    expect(read(all(Array.from({ length: MAX_POINTS + 1 }, () => ({})))).out).toBeInstanceOf(OtlpTooMuchError);
  });

  it("a body of nothing but objects is refused before it is parsed", () => {
    const parse = jest.spyOn(JSON, "parse");
    expect(() => parseOtlpJson(Buffer.from(`{"x":[${"{},".repeat(1_000_000)}{}]}`))).toThrow(OtlpTooMuchError);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    expect(parseOtlpJson(Buffer.from('{"resourceLogs":[]}'))).toEqual({ resourceLogs: [] });
    expect(() => decodeOtlpProto("logs", request(Buffer.concat(Array.from({ length: 400_001 }, () => bytes(6, "")))))).toThrow(OtlpTooMuchError);
  });
});

describe("OTLP as JSON", () => {
  const spans = (span: object, attributes: object[] = []) => ({ resourceSpans: [{ resource: { attributes }, scopeSpans: [{ spans: [span] }] }] });
  const base = { traceId: "AB".repeat(16), spanId: "cd".repeat(8), name: "work", startTimeUnixNano: String(NS), endTimeUnixNano: String(NS + 2_000_000n) };

  it("names the service after the app when the SDK did not", () => {
    expect(readSpans(spans(base), "shop", NOW)[0]).toMatchObject({ s: "shop", tr: "ab".repeat(16), d: 2, k: 0 });
    expect(readSpans(spans(base, [{ key: "service.name", value: { stringValue: "unknown_service:node" } }]), "shop", NOW)[0]!.s).toBe("shop");
  });

  it("leaves out a span without usable ids, and a parent that is all zeros", () => {
    expect(readSpans(spans({ ...base, traceId: "../../etc" }), "shop", NOW)).toEqual([]);
    expect(readSpans(spans({ ...base, spanId: "0".repeat(16) }), "shop", NOW)).toEqual([]);
    expect(readSpans(spans({ ...base, parentSpanId: "0".repeat(16) }), "shop", NOW)[0]).not.toHaveProperty("ps");
  });

  it("files a record with a wrong clock under the time it came", () => {
    expect(readSpans(spans({ ...base, startTimeUnixNano: "1", endTimeUnixNano: "2" }), "shop", NOW)[0]!.t).toBe(NOW);
    expect(readSpans(spans({ ...base, startTimeUnixNano: String(NS * 2n) }), "shop", NOW)[0]).toMatchObject({ t: NOW, d: 0 });
  });

  it("cuts long values and keeps a bounded number of attributes", () => {
    const attributes = Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, value: { stringValue: "x".repeat(5000) } }));
    const a = readSpans(spans({ ...base, attributes }), "shop", NOW)[0]!.a!;
    expect(Object.keys(a)).toHaveLength(64);
    expect(a.k0).toBe(`${"x".repeat(1024)}…`);
  });

  it("survives any shape", () => {
    for (const body of [null, 1, "x", [], {}, { resourceSpans: {} }, { resourceSpans: [null, { scopeSpans: [{ spans: [null, 3, {}] }] }] }]) expect(readSpans(body, "shop", NOW)).toEqual([]);
    const proto = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: "hi" }, attributes: [{ key: "__proto__", value: { stringValue: "x" } }] }] }] }] };
    expect(readLogs(proto, "shop", NOW)[0]).toMatchObject({ m: "hi", l: "info", t: NOW });
    expect(({} as { x?: unknown }).x).toBeUndefined();
  });

  it("tells the instances and attribute sets of a metric apart", () => {
    const seen: string[] = [];
    const body = { resourceMetrics: [{ resource: { attributes: [{ key: "service.instance.id", value: { stringValue: "one" } }] }, scopeMetrics: [{ metrics: [{ name: "m", gauge: { dataPoints: [{ asInt: "3", timeUnixNano: String(NS) }, { asDouble: 4, timeUnixNano: String(NS), attributes: [{ key: "route", value: { stringValue: "/" } }] }] } }] }] }] };
    expect(readMetrics(body, "shop", NOW, (s) => (seen.push(s), String(seen.length))).map((p) => [p.v, p.i, p.y])).toEqual([[3, "1", "gauge"], [4, "2", "gauge"]]);
    expect(seen[0]).toContain("one");
    expect(new Set(seen).size).toBe(2);
  });

  it.each([[1, "", "trace"], [9, "", "info"], [13, "", "warn"], [24, "", "fatal"], [undefined, "WARNING", "warn"], [0, "Error", "error"], [undefined, "", "info"]])("level %s %s", (n, name, level) => {
    expect(levelOf(n, name)).toBe(level);
  });
});
