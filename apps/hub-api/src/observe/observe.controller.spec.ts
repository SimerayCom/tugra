import { PassThrough } from "node:stream";
import { HttpException, UnauthorizedException } from "@nestjs/common";
import { OtlpController, readWindow } from "./observe.controller";
import type { ObserveService } from "./observe.service";

const HOUR = 3_600_000;

describe("readWindow", () => {
  it("is the last hour by default and a day at most", () => {
    expect(readWindow(undefined, undefined, 10 * HOUR)).toEqual({ from: 9 * HOUR, to: 10 * HOUR });
    expect(readWindow("1000", "2000")).toEqual({ from: 1000, to: 2000 });
    for (const [from, to] of [["2000", "1000"], ["x", "1"], ["0", String(25 * HOUR)], ["-5", "5"], ["1", "Infinity"]]) expect(() => readWindow(from, to)).toThrow();
  });
});

describe("OtlpController", () => {
  const request = (headers: Record<string, string>, body = "") => {
    const s = new PassThrough();
    s.end(body);
    return Object.assign(s, { headers }) as never;
  };
  const answer = () => ({ setHeader: jest.fn(), end: jest.fn() });
  const service = () => ({ admit: jest.fn(async () => ({ appId: "a", name: "shop" })), ingest: jest.fn(async () => undefined), allow: jest.fn(), spend: jest.fn() });

  it("answers in the type it was asked in", async () => {
    const svc = service();
    const c = new OtlpController(svc as unknown as ObserveService);
    const json = answer();
    await c.take("logs", request({ "x-tugra-token": "tok", "content-type": "application/json; charset=utf-8" }, "{}"), json);
    expect(svc.admit).toHaveBeenCalledWith("tok");
    expect(svc.ingest).toHaveBeenCalledWith({ appId: "a", name: "shop" }, "logs", true, Buffer.from("{}"));
    expect(json.setHeader).toHaveBeenCalledWith("content-type", "application/json");
    expect(json.end).toHaveBeenCalledWith("{}");
    const proto = answer();
    await c.take("traces", request({ authorization: "Bearer tok2", "content-type": "application/x-protobuf" }), proto);
    expect(svc.admit).toHaveBeenLastCalledWith("tok2");
    expect(proto.end).toHaveBeenCalledWith(undefined);
  });

  it("checks the token before it reads the body, and refuses another signal or type", async () => {
    const svc = service();
    const c = new OtlpController(svc as unknown as ObserveService);
    await expect(c.take("profiles", request({}), answer())).rejects.toMatchObject({ status: 400 });
    await expect(c.take("logs", request({ "x-tugra-token": "t", "content-type": "text/plain" }), answer())).rejects.toMatchObject({ status: 400 });
    svc.allow.mockImplementationOnce(() => {
      throw new HttpException("slow down", 429);
    });
    const early = request({ "x-tugra-token": "t", "content-type": "application/json" }, "{}") as unknown as PassThrough;
    await expect(c.take("logs", early as never, answer())).rejects.toMatchObject({ status: 429 });
    expect(early.listenerCount("data")).toBe(0);
    svc.admit.mockRejectedValue(new UnauthorizedException());
    const unread = request({ "content-type": "application/json" }, "{}") as unknown as PassThrough;
    await expect(c.take("logs", unread as never, answer())).rejects.toMatchObject({ status: 401 });
    expect(unread.listenerCount("data")).toBe(0);
    expect(svc.ingest).not.toHaveBeenCalled();
  });
});
