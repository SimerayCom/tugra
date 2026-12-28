import { cleanSample } from "../errors/core/sample";
import { tally } from "../errors/ledger";
import { readLogs, readSpans, type Attrs } from "../observe/otlp";
import { ErrorFinder, MAX_FOUND, toRaw } from "./otlp-errors";

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const STACK = "TypeError: cart is gone\n    at total (/app/src/cart.js:41:7)\n    at pay (/app/src/pay.js:9:3)";

const kv = (o: Attrs) => Object.entries(o).map(([key, v]) => ({ key, value: typeof v === "string" ? { stringValue: v } : { doubleValue: v } }));
const EXCEPTION = { "exception.type": "TypeError", "exception.message": "cart is gone", "exception.stacktrace": STACK };
const nano = (ms: number) => `${ms}000000`;

const span = (id: string, events: object[], attributes: Attrs = {}) => ({ traceId: TRACE, spanId: id.padStart(16, "0"), name: "GET /cart", startTimeUnixNano: nano(NOW - 50), endTimeUnixNano: nano(NOW), attributes: kv(attributes), events });
const thrownEvent = (at = NOW - 20, a: Attrs = EXCEPTION) => ({ timeUnixNano: nano(at), name: "exception", attributes: kv(a) });
const log = (a: Attrs, more: object = {}) => ({ timeUnixNano: nano(NOW - 10), severityNumber: 17, body: { stringValue: "failed" }, traceId: TRACE, spanId: "1".padStart(16, "0"), attributes: kv(a), ...more });

const RESOURCE = { "service.name": "api", "service.version": "1.4.0", "vcs.ref.head.revision": "3F2A1B9C3f2a1b9c3f2a1b9c3f2a1b9c3f2a1b9c", "deployment.environment.name": "production", "telemetry.sdk.language": "nodejs" };
const inSpans = (spans: object[], finder = new ErrorFinder(NOW), resource: Attrs = RESOURCE) => {
  for (const r of readSpans({ resourceSpans: [{ resource: { attributes: kv(resource) }, scopeSpans: [{ spans }] }] }, "shop", NOW, finder.span)) finder.take(r, r);
  return finder;
};
const inLogs = (logRecords: object[], finder = new ErrorFinder(NOW), resource: Attrs = RESOURCE) => {
  for (const r of readLogs({ resourceLogs: [{ resource: { attributes: kv(resource) }, scopeLogs: [{ logRecords }] }] }, "shop", NOW, finder.log)) finder.take(r, r);
  return finder;
};
const clean = (f: ErrorFinder, allowedKeys: string[] = []) => f.found.map((x) => cleanSample(toRaw(x), { secret: "s", allowedKeys }));

describe("errors in OpenTelemetry data", () => {
  it("reads one from the event of a span, with its release and commit", () => {
    const [s] = clean(inSpans([span("1", [thrownEvent()])]));
    expect(s).toMatchObject({
      at: NOW - 20, kind: "error", release: "1.4.0", commit: "3f2a1b9c3f2a1b9c3f2a1b9c3f2a1b9c3f2a1b9c", trace: TRACE, context: { service: "api", environment: "production", platform: "nodejs" },
      thrown: [{ type: "TypeError", message: "cart is gone", frames: [{ fn: "total", line: 41 }, { fn: "pay", line: 9 }] }],
    });
  });

  it("knows the same error as a log record and as the event of a span, and on its way through several spans", () => {
    const f = inLogs([log(EXCEPTION)], inSpans([span("1", [thrownEvent()]), span("2", [thrownEvent(NOW - 15)])]));
    expect(f.found).toHaveLength(1);
    // also in two requests
    expect(inLogs([log(EXCEPTION)]).found[0]!.key).toBe(f.found[0]!.key);
    const again = [...f.found, ...inLogs([log({ ...EXCEPTION, "exception.message": "no cart" }, { traceId: "1".repeat(32) })]).found];
    expect(tally(again.map((x) => ({ key: x.key, scope: x.service, sample: cleanSample(toRaw(x), { secret: "s", allowedKeys: [] }) })))).toHaveLength(1);
  });

  it("counts errors without a trace by their time, and the same one sent again once", () => {
    const bare = (at: number) => log(EXCEPTION, { traceId: "", spanId: "", timeUnixNano: nano(at) });
    expect(inLogs([bare(NOW - 3), bare(NOW - 2), bare(NOW - 3)]).found).toHaveLength(2);
    expect(inLogs([bare(NOW - 3)]).found[0]!.key).toBe(inLogs([bare(NOW - 3)]).found[0]!.key);
    // some send only when it was seen
    const observed = (at: number) => log(EXCEPTION, { traceId: "", spanId: "", timeUnixNano: "0", observedTimeUnixNano: nano(at) });
    expect(inLogs([observed(NOW - 3), observed(NOW - 2)]).found).toHaveLength(2);
  });

  it("keeps where it was thrown and what caused it when the trace is long", () => {
    const frames = (n: number, name: string) => Array.from({ length: n }, (_, i) => `  File "/app/lib/${name}${i}.py", line ${i + 1}, in ${name}${i}\n    return ${name}(${i})`).join("\n");
    const py = (fn: string) => `Traceback (most recent call last):\n${frames(150, "outer")}\n  File "/app/shop/cart.py", line 9, in ${fn}\n    x["id"]\nKeyError: 'id'`;
    const read = (stack: string) => clean(inLogs([log({ "exception.type": "KeyError", "exception.message": "'id'", "exception.stacktrace": stack })]))[0]!;
    expect(py("total").length).toBeGreaterThan(8192);
    expect(read(py("total")).thrown[0]!.frames[0]).toMatchObject({ fn: "total", line: 9 });
    const lines = (n: number, name: string) => Array.from({ length: n }, (_, i) => `\tat com.shop.${name}.f${i}(${name}.java:${i + 1})`).join("\n");
    const java = `com.shop.Wrapped: no\n${lines(300, "Outer")}\nCaused by: com.shop.Root: gone\n${lines(3, "Inner")}\n\t... 290 more`;
    expect(read(java).thrown.map((t) => [t.type, t.frames[0]!.fn])).toEqual([["KeyError", "com.shop.Outer.f0"], ["com.shop.Root", "com.shop.Inner.f0"]]);
    // a cause with more places than fit keeps the ones next to where it was thrown
    const deep = `com.shop.Wrapped: no\n${lines(300, "Outer")}\nCaused by: com.shop.Root: gone\n${lines(300, "Inner")}\n\t... 290 more`;
    expect(read(deep).thrown.map((t) => [t.type, t.frames[0]!.fn])).toEqual([["KeyError", "com.shop.Outer.f0"], ["com.shop.Root", "com.shop.Inner.f0"]]);
    // a last message longer than what is kept does not take the place away
    expect(read(`${py("total")} ${"x".repeat(9_000)}`).thrown[0]).toMatchObject({ type: "KeyError", frames: expect.arrayContaining([expect.objectContaining({ fn: "total", line: 9 })]) });
  });

  it("cuts no message in the middle, where half of a secret could be left", () => {
    const secret = Array.from({ length: 70 }, (_, i) => `part${i}`.padEnd(64, "x")).join("\n");
    const frames = Array.from({ length: 200 }, (_, i) => `\tat com.shop.Outer.f${i}(Outer.java:${i + 1})`).join("\n");
    const stack = `com.shop.Wrapped: no\n${frames}\nCaused by: com.shop.Root: ${secret}\n\tat com.shop.Inner.f(Inner.java:1)`;
    const kept = inLogs([log({ "exception.type": "X", "exception.message": "x", "exception.stacktrace": stack })]).found[0]!.stack;
    expect([kept.length <= 8300, kept.includes("part"), kept.includes("com.shop.Inner.f")]).toEqual([true, false, true]);
  });

  it("is not stopped by a time that is none", () => {
    expect(inLogs([log(EXCEPTION, { traceId: "", timeUnixNano: { toString: null }, observedTimeUnixNano: [] })]).found).toHaveLength(1);
  });

  it("leaves alone what is no error: other events and records, and an exception that was logged as a warning", () => {
    expect(inSpans([span("1", [{ timeUnixNano: nano(NOW), name: "cache.miss", attributes: kv({ key: "a" }) }])]).found).toEqual([]);
    expect(inLogs([log({ user: "x" }), log(EXCEPTION, { severityNumber: 13 }), log(EXCEPTION, { severityNumber: undefined, severityText: "INFO" })]).found).toEqual([]);
  });

  it("takes one from a logger without levels, and calls a fatal one a crash", () => {
    expect(inLogs([log(EXCEPTION, { severityNumber: undefined }), log(EXCEPTION, { severityNumber: 21, traceId: "1".repeat(32) })]).found.map((x) => x.kind)).toEqual(["error", "crash"]);
  });

  it("manages without a stack trace, or with one it cannot read", () => {
    for (const stack of ["", "???"]) {
      const [s] = clean(inLogs([log({ "exception.type": "Timeout", "exception.message": "no answer", "exception.stacktrace": stack })]));
      expect(s!.thrown).toEqual([{ type: "Timeout", message: "no answer", frames: [] }]);
    }
  });

  it("takes the type and the message from the trace when only that was sent", () => {
    expect(clean(inLogs([log({ "exception.stacktrace": STACK })]))[0]!.thrown[0]).toMatchObject({ type: "TypeError", message: "cart is gone" });
  });

  it("says nothing about a release it was not told, and takes a version that is a commit for one", () => {
    expect(clean(inLogs([log(EXCEPTION)], undefined, {}))[0]).toMatchObject({ release: null, commit: null, context: { service: "shop" } });
    const sha = "3f2a1b9c".repeat(5);
    expect(clean(inLogs([log(EXCEPTION)], undefined, { "service.version": sha }))[0]).toMatchObject({ release: sha, commit: sha });
  });

  it("keeps an attribute only when its name was allowed, and of a person only a digest", () => {
    const f = inSpans([span("1", [thrownEvent()], { "user.id": "ann", "cart.size": 3, "cart.owner": "x" })]);
    const [s] = clean(f, ["cart.size", "user.id"]);
    expect(s!.keys).toEqual({ "cart.size": "3" });
    expect(s!.person).toMatch(/\S/);
    expect(JSON.stringify(s)).not.toMatch(/"ann"|cart\.owner/);
  });

  it("uses the texts as they are stored, not as they came", () => {
    const finder = new ErrorFinder(NOW);
    const [r] = readLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: [log(EXCEPTION)] }] }] }, "shop", NOW, finder.log);
    finder.take(r!, { ...r!, a: { ...r!.a, "exception.message": "hidden" } });
    expect(finder.found[0]!.message).toBe("hidden");
  });

  it("does not believe a time that is far off, or in the future", () => {
    const f = inSpans([span("1", [thrownEvent(NOW - 90 * 86_400_000), thrownEvent(NOW + 3_600_000, { "exception.type": "B" })])]);
    expect(f.found.map((x) => x.at)).toEqual([NOW - 50, NOW]);
  });

  it("takes only so many from one request and counts the rest", () => {
    const f = inLogs(Array.from({ length: MAX_FOUND + 7 }, (_, i) => log({ ...EXCEPTION, "exception.message": `no ${i}` })));
    expect([f.found.length, f.left]).toEqual([MAX_FOUND, 7]);
  });
});
