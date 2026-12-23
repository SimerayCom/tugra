const seen: Array<Record<string, unknown>> = [];
const fakeRequest = (opts: Record<string, unknown>, cb: (res: unknown) => void) => {
  seen.push(opts);
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const req = {
    on: (e: string, f: (...a: unknown[]) => void) => ((handlers[e] = f), req),
    end: () => {
      const res = { statusCode: 204, headers: {}, on: (e: string, f: () => void) => (e === "end" ? setImmediate(f) : undefined) };
      cb(res);
    },
    destroy: () => undefined,
  };
  return req;
};
jest.mock("node:http", () => ({ ...jest.requireActual("node:http"), request: (o: Record<string, unknown>, cb: (r: unknown) => void) => fakeRequest(o, cb) }));
jest.mock("node:https", () => ({ ...jest.requireActual("node:https"), request: (o: Record<string, unknown>, cb: (r: unknown) => void) => fakeRequest(o, cb) }));
import { realTransport } from "./preview-fetch";

describe("r2: a probe never rides a pooled socket", () => {
  it("every request opts out of the shared agent and asks for the connection to close, public-only or not, pinned or not", async () => {
    await realTransport({ host: "app.example.com", path: "/", ip: "203.0.113.7", scheme: "http", publicOnly: true });
    await realTransport({ host: "app.example.com", path: "/", ip: "203.0.113.7", scheme: "https" });
    expect(seen).toHaveLength(2);
    for (const o of seen) {
      // `agent: false` = a new, unpooled agent: a socket kept alive for this host by another caller (one whose policy allows private addresses) can never be reused here
      expect(o.agent).toBe(false);
      expect((o.headers as Record<string, string>).Connection).toBe("close");
      expect(typeof o.lookup).toBe("function");
    }
  });
});
