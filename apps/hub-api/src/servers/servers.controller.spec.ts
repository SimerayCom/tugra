import { ReadCoalescer } from "../common/read-coalescer";
import { Subject } from "rxjs";
import { ServersController } from "./servers.controller";
import type { ServersService } from "./servers.service";
import type { ServerTeamTransferService } from "./server-team-transfer.service";
import type { MetricsService } from "../metrics/metrics.service";
import type { MetricsLiveService } from "../metrics/metrics-live.service";
import type { ContainerMetricsService } from "../metrics/container-metrics.service";

describe("ServersController.streamMetrics", () => {
  function build() {
    const samples = new Subject<unknown>();
    const moved = new Subject<string>();
    const servers = { getForUser: jest.fn().mockResolvedValue({ id: "srv1" }), teamChanged$: () => moved.asObservable() };
    const live = { subscribe: jest.fn(() => samples.asObservable()) };
    const ctrl = new ServersController(
      servers as unknown as ServersService,
      {} as ServerTeamTransferService,
      {} as MetricsService,
      live as unknown as MetricsLiveService,
      {} as ContainerMetricsService,
      new ReadCoalescer(),
    );
    return { ctrl, samples, moved, servers };
  }

  it("authorizes once, forwards samples, and completes when its own server changes team", async () => {
    const { ctrl, samples, moved, servers } = build();
    const got: string[] = [];
    let done = false;
    ctrl.streamMetrics({ userId: "u1" } as never, "srv1").subscribe({ next: (e) => got.push(String(e.data)), complete: () => (done = true) });
    await new Promise((r) => setImmediate(r));
    expect(servers.getForUser).toHaveBeenCalledWith("u1", "srv1");
    samples.next({ cpu: 1 });
    expect(got).toEqual([JSON.stringify({ cpu: 1 })]);

    moved.next("other-server");
    expect(done).toBe(false);
    moved.next("srv1");
    expect(done).toBe(true);
    samples.next({ cpu: 2 });
    expect(got).toHaveLength(1);
  });
});

describe("ServersController: one container's history by name", () => {
  const make = () => {
    const servers = { getForUser: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }), containerLimit: jest.fn().mockResolvedValue(null) };
    const containerMetrics = { forApp: jest.fn().mockResolvedValue({ containers: [{ name: "app-x", samples: [] }] }), forServer: jest.fn().mockResolvedValue({ containers: [] }) };
    const coalescer = { run: jest.fn((_k: string, fn: () => unknown) => fn()) };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ServersController } = require("./servers.controller");
    const c = new ServersController(servers, {}, {}, {}, containerMetrics, coalescer);
    return { c, servers, containerMetrics };
  };
  const user = { userId: "u1" } as never;

  it("returns the named container's samples over the range, after the membership check", async () => {
    const { c, servers, containerMetrics } = make();
    await expect(c.serverContainers(user, "s1", "app-x", "24h")).resolves.toEqual({ containers: [{ name: "app-x", samples: [] }] });
    expect(servers.getForUser).toHaveBeenCalledWith("u1", "s1");
    expect(containerMetrics.forApp).toHaveBeenCalledWith("s1", "app-x", "24h");
  });

  it("refuses anything that is not a container name, and lists every container without one", async () => {
    const { c, containerMetrics } = make();
    await expect(c.serverContainers(user, "s1", "../x", undefined)).rejects.toThrow(/container name/);
    await c.serverContainers(user, "s1", undefined, undefined);
    expect(containerMetrics.forServer).toHaveBeenCalledWith("s1");
  });

  it("a member who reaches only some projects gets those containers, from a warm list too, and no history of another", async () => {
    const all = [{ name: "tugra_app1", resourceId: "app1" }, { name: "shop-web-1", resourceId: "app1" }, { name: "tugra_app2", resourceId: "app2" }, { name: "nginx" }];
    const servers = {
      getForUser: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }),
      containerLimit: jest.fn(async (uid: string) => (uid === "u2" ? { servers: new Set(["s1"]), resources: new Set(["app1"]) } : null)),
    };
    const containerMetrics = { forApp: jest.fn().mockResolvedValue({ containers: [{ name: "tugra_app1", samples: [] }] }), forServer: jest.fn().mockResolvedValue({ containers: all }) };
    const c = new ServersController(servers as never, {} as never, {} as never, {} as never, containerMetrics as never, new ReadCoalescer());
    const limited = { userId: "u2" } as never;
    expect(await c.serverContainers(user, "s1")).toEqual({ containers: all });
    expect(await c.serverContainers(limited, "s1")).toEqual({ containers: all.slice(0, 2) });
    expect(await c.serverContainers(user, "s1")).toEqual({ containers: all }); // the shared answer was not changed
    expect(containerMetrics.forServer).toHaveBeenCalledTimes(1);

    expect(await c.serverContainers(limited, "s1", "tugra_app2", "24h")).toEqual({ containers: [] });
    expect(await c.serverContainers(limited, "s1", "nginx", "24h")).toEqual({ containers: [] });
    expect(containerMetrics.forApp).not.toHaveBeenCalled();
    expect((await c.serverContainers(limited, "s1", "tugra_app1", "24h")).containers).toHaveLength(1);
  });
});
