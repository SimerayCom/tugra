import { MASK } from "../applications/log-mask";
import { maskFor, maskLog, maskSpan } from "./mask";
import type { LogRecord, SpanRecord } from "./otlp";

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
