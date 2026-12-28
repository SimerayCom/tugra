import { MASK } from "../applications/log-mask";
import { maskFor, maskLog, maskMetric, maskSpan, storedMask } from "./mask";
import type { LogRecord, MetricRecord, SpanRecord } from "./otlp";

const span: SpanRecord = {
  t: 1, d: 1, tr: "a", sp: "b", n: "GET /?token=abc123", k: 2, s: "hunter2hunter2", m: "could not log in with hunter2hunter2",
  a: { "db.password": "x", "http.request.header.cookie": "sid=1", "gen_ai.usage.input_tokens": 12, "db.url": "postgres://u:pw@db/x", plain: "hello", empty: "" },
  ev: [{ t: 1, n: "exception", a: { "exception.message": "Bearer abcdefghijkl" } }],
};

describe("what is hidden before telemetry is stored", () => {
  it("hides known values, secret names, address credentials and bearer tokens, and keeps the rest", () => {
    const out = maskSpan(span, maskFor([span], ["hunter2hunter2"]));
    expect(out.m).toBe(`could not log in with ${MASK}`);
    expect(out.n).toBe(`GET /?token=${MASK}`);
    expect(out.a).toEqual({ "db.password": MASK, "http.request.header.cookie": MASK, "gen_ai.usage.input_tokens": 12, "db.url": `postgres://u:${MASK}@db/x`, plain: "hello", empty: "" });
    expect(out.ev![0]!.a).toEqual({ "exception.message": `Bearer ${MASK}` });
    expect(out.s).toBe(span.s); // how the data is found
  });

  it("hides a number or a yes/no whose name says it is a secret, and leaves counts and ordinary numbers", () => {
    const a = {
      "user.password": 12345678, "session.token": 99887766, apiKey: 42, "http.request.header.cookie": 7, "auth.required": true, "db.password.set": false,
      "gen_ai.usage.input_tokens": 12, "gen_ai.request.max_tokens": 4096, "llm.token_count.prompt": 3, "token_usage.input": 12, maxTokens: 9, "password.length": 14, passwordLength: 14, "token.expires_at": 1_790_000_000,
      "http.response.status_code": 200, "retry.count": 0, cached: true, ratio: 0.5,
    };
    const hidden = { "user.password": MASK, "session.token": MASK, apiKey: MASK, "http.request.header.cookie": MASK, "auth.required": MASK, "db.password.set": MASK };
    const with_ = { ...span, a, ev: [{ t: 1, n: "exception", a }] };
    const out = maskSpan(with_, maskFor([with_], null));
    expect(out.a).toEqual({ ...a, ...hidden });
    expect(out.ev![0]!.a).toEqual({ ...a, ...hidden });
    const log: LogRecord = { t: 1, s: "api", l: "info", m: "x", a };
    expect(maskLog(log, maskFor([log], null)).a).toEqual({ ...a, ...hidden });
  });

  it("hides what a service name carries of a secret or a person, and leaves every other name, so that it can still be found", () => {
    const service = maskFor([], ["checkout-service"]).service;
    for (const name of ["api", "checkout-service", "auth:api", "token-service:8080", "s3-auth:v2", "key/worker", "Sipariş servisi", "api-5551234567", "shop@1.2.3", "node 10.0.0.4", "a.b.c:d"]) expect(service(name)).toBe(name);
    expect(service("api of jane.doe@example.com")).toBe("api of [email]");
    expect(service("worker-key password=abc123xyz")).toBe(`worker-key password=${MASK}`);
    expect(service("password:letmein")).toBe(`password:${MASK}`);
    expect(service("https://bob:s3cr3t@example.com/api")).not.toContain("s3cr3t");
    expect(service("https://bob:s3cr…")).toBe(`https://bob:${MASK}…`);
    // every record goes through it
    const [s, l, m] = [{ ...span, s: "api jane.doe@example.com" }, { t: 1, s: "api jane.doe@example.com", l: "info", m: "x" } as LogRecord, { t: 1, s: "api jane.doe@example.com", n: "x", y: "gauge", v: 1, i: "i" } as MetricRecord];
    const mask = maskFor([s, l, m], null);
    expect([maskSpan(s, mask).s, maskLog(l, mask).s, maskMetric(m, mask).s]).toEqual(["api [email]", "api [email]", "api [email]"]);
  });

  it("hides what a unit carries, and leaves a unit", () => {
    const unit = (u: string) => {
      const m: MetricRecord = { t: 1, s: "api", n: "x", u, y: "gauge", v: 5, i: "i" };
      return maskMetric(m, maskFor([m], ["hunter2hunter2"]));
    };
    expect(unit("{jane.doe@example.com}").u).toBe("{[email]}");
    expect(unit("hunter2hunter2").u).toBe(MASK);
    for (const u of ["ms", "By", "1", "{token}", "{request}/s", "km/h", "%"]) expect(unit(u)).toMatchObject({ u, v: 5 });
  });

  it("hides the same in what was stored before, and changes nothing that is hidden already", () => {
    const hide = storedMask(["hunter2hunter2"]);
    const old: SpanRecord = { ...span, s: "api jane.doe@example.com", a: { "user.password": 12345678, "http.response.status_code": 200, plain: "hello" }, ev: [{ t: 1, n: "e", a: { "auth.required": true } }, { t: 2, n: "f" }] };
    const out = hide(old);
    expect(out).toEqual({ ...old, s: "api [email]", a: { "user.password": MASK, "http.response.status_code": 200, plain: "hello" }, ev: [{ t: 1, n: "e", a: { "auth.required": MASK } }, { t: 2, n: "f" }] });
    expect(hide(out)).toEqual(out);
    const m: MetricRecord = { t: 1, s: "api", n: "x", u: "hunter2hunter2", y: "gauge", v: 5, i: "i" };
    expect(hide(m)).toEqual({ ...m, u: MASK });
  });

  it("goes by names alone when the app's values could not be read", () => {
    const log: LogRecord = { t: 1, s: "api", l: "info", m: "password=topsecret and hunter2hunter2" };
    expect(maskLog(log, maskFor([log], null)).m).toBe(`password=${MASK} and hunter2hunter2`);
  });

  it("hides the start of a value where a long text was cut", () => {
    const log: LogRecord = { t: 1, s: "api", l: "info", m: "sent hunter2hun…", a: { url: "https://bob:s3cr…" } };
    const out = maskLog(log, maskFor([log], ["hunter2hunter2"]));
    expect(out.m).toBe(`sent ${MASK}…`);
    expect(out.a!.url).toBe(`https://bob:${MASK}…`);
  });
});
