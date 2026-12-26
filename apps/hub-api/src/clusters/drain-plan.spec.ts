import { nodeFits, planDrain, type DrainApp } from "./drain-plan";
import type { NodeService } from "../deploy/node-services-script";
import type { SwarmLiveNode } from "./swarm.service";

const node = (id: string, over: Partial<SwarmLiveNode> = {}): SwarmLiveNode => ({ id, hostname: `host-${id}`, role: "worker", state: "ready", availability: "active", labels: {}, ...over });
const svc = (over: Partial<NodeService> = {}): NodeService => ({ id: "s1", name: "tugra_a1", global: false, tasks: 1, localData: false, constraints: [], ...over });
const app = (over: Partial<DrainApp> = {}): DrainApp => ({ id: "a1", name: "shop", volumes: [], constraintServerId: null, ...over });
const plan = (services: NodeService[], o: { live?: SwarmLiveNode[]; apps?: DrainApp[]; self?: SwarmLiveNode } = {}) => {
  const self = o.self ?? node("n1");
  return planDrain({ serverId: "w1", name: "worker-1", node: self, live: [self, ...(o.live ?? [node("n2")])], services, apps: o.apps ?? [app()] });
};
const effect = (s: Partial<NodeService>, live?: SwarmLiveNode[]) => plan([svc(s)], { live }).services[0].effect;

describe("what happens to a service when its node is emptied", () => {
  it("one that keeps nothing here moves to another node", () => {
    const p = plan([svc()]);
    expect(p.services).toEqual([{ id: "s1", name: "tugra_a1", app: { id: "a1", name: "shop" }, ingress: false, tasks: 1, effect: "moves" }]);
    expect([p.blocked, p.needsAcknowledgement]).toEqual([false, { drain: false, remove: false }]);
  });

  it("one kept here with its data waits, and that takes a yes", () => {
    const p = plan([svc({ localData: true, constraints: ["node.id==n1"] })]);
    expect(p.services[0].effect).toBe("waits");
    expect([p.blocked, p.needsAcknowledgement]).toEqual([false, { drain: true, remove: true }]);
  });

  it("an app of Tugra that would start without its data blocks; a service Tugra does not know takes a yes", () => {
    const mine = plan([svc({ localData: true })]);
    expect([mine.services[0].effect, mine.blocked]).toEqual(["starts_empty", true]);
    const other = plan([svc({ name: "someone_db", localData: true })]);
    expect([other.services[0].effect, other.services[0].app, other.blocked, other.needsAcknowledgement.drain]).toEqual(["starts_empty", null, false, true]);
  });

  it.each([
    ["there is no other node", []],
    ["the other node is drained too", [node("n2", { availability: "drain" })]],
    ["the other node is paused", [node("n2", { availability: "pause" })]],
    ["the other node is down", [node("n2", { state: "down" })]],
  ])("stops when %s", (_n, live) => {
    expect(effect({}, live)).toBe("stops");
    expect(effect({ localData: true }, live)).toBe("waits"); // nowhere to start empty
  });

  it("a rule only this node fits, or one Tugra cannot judge, is not called a move", () => {
    expect(effect({ constraints: ["node.labels.zone==east"] }, [node("n2", { labels: { zone: "west" } })])).toBe("stops");
    expect(effect({ constraints: ["node.labels.zone==east"] }, [node("n2", { labels: { zone: "east" } })])).toBe("moves");
    expect(effect({ constraints: ["node.platform.arch==arm64"] })).toBe("stops");
    // both rules must fit the same node
    expect(effect({ constraints: ["node.labels.a==1", "node.labels.b==1"] }, [node("n2", { labels: { a: "1" } }), node("n3", { labels: { b: "1" } })])).toBe("stops");
  });

  it("a rule Tugra cannot judge never promises that the data stays in reach", () => {
    expect(effect({ localData: true, constraints: ["node.platform.os==linux"] })).toBe("starts_empty");
    expect(effect({ localData: true, constraints: ["node.platform.os==linux", "node.id==n1"] })).toBe("waits"); // the other rule settles it
  });

  it("a global service only stops here; the ingress is not data", () => {
    expect(effect({ global: true, localData: true })).toBe("global");
    const p = plan([svc({ name: "tugra-swarm-proxy", localData: true, constraints: ["node.labels.tugra.proxy==true"] })]);
    expect(p.services[0]).toMatchObject({ ingress: true, effect: "stops" });
    expect(p.needsAcknowledgement.drain).toBe(true);
  });

  it("names the apps whose volumes are on this server, running or not: they matter when the server leaves", () => {
    const vols = [{ name: "data", path: "/data" }];
    const p = plan([], { apps: [app({ volumes: vols, constraintServerId: "w1" }), app({ id: "a2", volumes: vols, constraintServerId: "other" }), app({ id: "a3", constraintServerId: "w1" })] });
    expect(p.dataApps).toEqual([{ id: "a1", name: "shop" }]);
    expect(p.needsAcknowledgement).toEqual({ drain: false, remove: true });
  });
});

describe("the word that confirms a preview", () => {
  it("stays the same while the list does, whatever its order, and changes with it", () => {
    const [a, b] = [svc(), svc({ id: "s2", name: "tugra_a2" })];
    const base = plan([a, b]).confirm;
    expect(plan([b, a]).confirm).toBe(base);
    expect(plan([{ ...a, tasks: 3 }, b]).confirm).toBe(base); // one more replica changes nothing that was read
    expect(plan([a]).confirm).not.toBe(base);
    expect(plan([a, b], { live: [] }).confirm).not.toBe(base); // same services, another fate
    expect(plan([a, b], { self: node("n1", { availability: "drain" }) }).confirm).not.toBe(base);
    expect(plan([a, b], { apps: [app({ volumes: [{ name: "d", path: "/d" }], constraintServerId: "w1" })] }).confirm).not.toBe(base);
  });
});

describe("a Docker placement rule against a node", () => {
  const n = node("n1", { role: "manager", labels: { Zone: "East" } });
  it.each([
    ["node.id==n1", true], ["node.id == n2", false], ["node.id!=n2", true], ["node.hostname==HOST-N1", true], ["node.role==manager", true],
    ["node.role != manager", false], ["node.labels.Zone==east", true], ["node.labels.missing!=x", true], ["node.labels.missing==x", false],
    ["engine.labels.x==y", null], ["nonsense", null],
  ])("%s → %s", (expr, fits) => expect(nodeFits(n, expr)).toBe(fits));
});
