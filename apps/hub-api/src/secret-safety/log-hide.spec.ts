import { firstValueFrom, from, of, toArray } from "rxjs";
import type { DeployLogEvent } from "../agent-gateway/deploy-log.hub";
import type { LogStreamEvent } from "../agent-gateway/log-stream.service";
import { hideInDeployStream, hideInLogStream } from "./log-hide";

const SECRET = "hidden-value-42";
const chunks = (...data: string[]): DeployLogEvent[] => data.map((d) => ({ type: "chunk", data: d }));
const deploy = async (events: DeployLogEvent[]) => firstValueFrom(hideInDeployStream(from(events), [SECRET]).pipe(toArray()));
const text = (events: DeployLogEvent[]) => events.map((e) => (e.type === "chunk" ? e.data : "")).join("");

describe("hideInDeployStream", () => {
  it("finds a value cut anywhere between two chunks", async () => {
    for (let i = 1; i < SECRET.length; i++) {
      const out = text(await deploy(chunks(`a ${SECRET.slice(0, i)}`, `${SECRET.slice(i)} b\nnext\n`)));
      expect(out).toBe("a •••• b\nnext\n");
    }
  });

  it("the last line comes out before the event that ends the deploy, and without one too", async () => {
    const done = { type: "done", status: "SUCCESS" } as unknown as DeployLogEvent;
    const out = await deploy([...chunks(`no line end ${SECRET}`), done]);
    expect(out).toEqual([{ type: "chunk", data: "no line end ••••" }, done]);
    expect(text(await deploy(chunks("tail")))).toBe("tail");
  });

  it("a line that never ends is not held forever and still hides the value", async () => {
    const out = text(await deploy(chunks("x".repeat(70_000), SECRET.slice(0, 5), SECRET.slice(5), "y".repeat(70_000), "\n")));
    expect(out).not.toContain(SECRET);
    expect(out).toContain("••••");
    expect(out.length).toBeGreaterThan(139_000);
  });

  it("without anything to hide the stream is the same object", () => {
    const s = of<DeployLogEvent>();
    expect(hideInDeployStream(s, null)).toBe(s);
  });
});

describe("hideInLogStream", () => {
  it("hides line by line and drops a line that matched the search only inside the value", async () => {
    const events = [{ chunk: `one ${SECRET}` }, { chunk: "two 42" }] as unknown as LogStreamEvent[];
    const all = await firstValueFrom(hideInLogStream(from(events), [SECRET]).pipe(toArray()));
    expect(all.map((e) => e.chunk)).toEqual(["one ••••", "two 42"]);
    const found = await firstValueFrom(hideInLogStream(from(events), [SECRET], "42").pipe(toArray()));
    expect(found.map((e) => e.chunk)).toEqual(["two 42"]);
  });
});
