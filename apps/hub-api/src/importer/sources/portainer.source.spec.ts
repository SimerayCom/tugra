import { planImport } from "../import-planner";
import { buildPreflight } from "../preflight";
import { firstTarFile, parsePathStat, PortainerSource } from "./portainer.source";
import { traefikDomains } from "./portainer-map";

const container = (project: string | null, service: string, over: Record<string, unknown> = {}) => ({
  Id: `id-${project}-${service}`,
  Names: [`/${project ? `${project}-${service}-1` : service}`],
  Image: "nginx:1.29",
  Labels: project ? { "com.docker.compose.project": project, "com.docker.compose.service": service } : {},
  Mounts: [],
  ...over,
});

/** One tar entry, as Docker's archive endpoint answers for a file. */
function tar(name: string, body: string, type = "0", mode = "0000644"): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0);
  h.write(`${mode}\0`, 100);
  h.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
  h.write(type, 156);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([h, Buffer.from(body), pad, Buffer.alloc(1024)]);
}

const COMPOSE = "services:\n  web:\n    image: nginx:1.29\n    ports: ['8080:80']\n    environment: [API_KEY]\n    volumes: ['./nginx.conf:/etc/nginx/nginx.conf:ro']\n  db:\n    image: postgres:17\n    volumes: ['pgdata:/var/lib/postgresql/data']\nvolumes:\n  pgdata: {}\n";

const pathStat = (mode: number, size = 9): string => Buffer.from(JSON.stringify({ name: "x", size, mode, mtime: "", linkTarget: "" })).toString("base64");

const ANSWERS: Record<string, unknown> = {
  "/endpoints": [
    { Id: 1, Name: "main", Type: 1, URL: "unix:///var/run/docker.sock" },
    { Id: 2, Name: "kube", Type: 5, URL: "https://k" },
    { Id: 3, Name: "away", Type: 2, URL: "tcp://203.0.113.9:9001" },
  ],
  "/stacks": [
    { Id: 4, Name: "Shop", Type: 2, EndpointId: 1, Status: 1, Env: [{ name: "API_KEY", value: "topsecret" }] },
    { Id: 5, Name: "cluster", Type: 1, EndpointId: 1, Status: 1 },
    { Id: 6, Name: "faraway", Type: 2, EndpointId: 3, Status: 1 },
    { Id: 7, Name: "many", Type: 2, EndpointId: 1, AdditionalFiles: ["b.yml"] },
  ],
  "/stacks/4": { Id: 4, Name: "Shop", Type: 2, EndpointId: 1, Env: [{ name: "API_KEY", value: "topsecret" }] },
  "/stacks/4/file": { StackFileContent: COMPOSE },
  "/stacks/6/file": { StackFileContent: COMPOSE },
  "/stacks/7/file": { StackFileContent: COMPOSE },
  "/registries": [{ Id: 1, Name: "private" }],
  "/users/me": { Id: 2, Role: 2 },
  "/endpoints/1/docker/containers/json?all=1": [
    container("shop", "web", { Mounts: [{ Type: "bind", Source: "/data/compose/4/nginx.conf", Destination: "/etc/nginx/nginx.conf" }] }),
    container("shop", "db", { Image: "postgres:17", Mounts: [{ Type: "volume", Name: "shop_pgdata", Destination: "/var/lib/postgresql/data" }] }),
    container("byhand", "x"),
    container(null, "lonely"),
    container(null, "portainer", { Image: "portainer/portainer-ce:lts" }),
  ],
  "/endpoints/1/docker/info": { ID: "DAEMON" },
  "/endpoints/1/docker/volumes": { Volumes: [{ Name: "shop_pgdata" }, { Name: "orphan" }] },
  "/endpoints/1/docker/images/json": [{ RepoTags: ["nginx:1.29"], RepoDigests: ["nginx@sha256:x"] }, { RepoTags: ["postgres:17"], RepoDigests: [] }],
  "/endpoints/1/docker/system/df?type=volume": { Volumes: [{ Name: "shop_pgdata", UsageData: { Size: 4096 } }] },
};

function make(over: Record<string, unknown> = {}, bytes: () => Buffer = () => tar("nginx.conf", "events {}"), stat?: string) {
  const answers = { ...ANSWERS, ...over };
  const asked: string[] = [];
  const client = {
    get: async <T,>(path: string): Promise<T> => {
      asked.push(path);
      if (!(path in answers)) throw new Error("Portainer API error 404");
      return answers[path] as T;
    },
    getBytes: async (path: string) => (asked.push(path), bytes()),
    header: async (path: string) => (asked.push(`HEAD ${path}`), stat),
  };
  return { source: new PortainerSource(client), asked };
}

describe("PortainerSource.discover", () => {
  it("makes one item of a compose stack, with its data, ports and members", async () => {
    const fleet = await make().source.discover();
    expect(fleet.services).toHaveLength(1);
    expect(fleet.services[0]).toMatchObject({ sourceRef: "stack-4", name: "Shop", serverRef: "env-1", serverName: "main", keepPorts: true, composeSource: { project: "shop", daemonId: "DAEMON" }, volumeBytes: { pgdata: 4096 }, members: [{ name: "db" }, { name: "web" }] });
  });

  it("lists everything it leaves behind, each with a reason", async () => {
    const { notMoved } = await make().source.discover();
    expect(notMoved!.map((n) => `${n.kind}:${n.name}:${n.reasonCode}`).sort()).toEqual([
      "container:lonely:portainer_container",
      "container:portainer:portainer_itself",
      "environment:away:portainer_environment_unreachable",
      "environment:kube:portainer_environment_type",
      "registry:private:portainer_registry",
      "stack:byhand:portainer_external_stack",
      "stack:cluster:portainer_swarm_stack",
      "stack:faraway:portainer_environment_unreachable",
      "stack:many:portainer_extra_files",
      "volume:orphan:portainer_unused_volume",
    ]);
    expect(notMoved!.every((n) => n.reason.length > 0)).toBe(true);
  });

  it("lists a container of a stack that is not in the stack's file, and leaves it out of the members", async () => {
    const all = ANSWERS["/endpoints/1/docker/containers/json?all=1"] as object[];
    const run = container("shop", "web", { Id: "run", Names: ["/shop-web-run-1"], Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web", "com.docker.compose.oneoff": "True" } });
    const second = (Id: string, Name: string) => container("shop", "web", { Id, Names: [`/${Id}`], Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web", "com.docker.compose.container-number": "2" }, Mounts: [{ Type: "volume", Name, Destination: "/d" }] });
    const fleet = await make({ "/endpoints/1/docker/containers/json?all=1": [...all, container("shop", "old"), run, second("shop-web-2", "ab".repeat(32)), second("shop-web-3", "shop_named")] }).source.discover();
    expect(fleet.notMoved!.filter((n) => n.name.startsWith("shop-")).map((n) => [n.name, n.reasonCode])).toEqual([["shop-old-1", "portainer_container_left"], ["shop-web-run-1", "portainer_run_container"], ["shop-web-2", "portainer_replica_volume"]]);
    expect(fleet.services[0].members!.map((m) => m.name)).toEqual(["db", "web"]);
  });

  it("carries no variable value anywhere in the fleet, the plan or the preflight", async () => {
    const fleet = await make().source.discover();
    const plan = planImport(fleet, { sourceKind: "portainer" });
    expect(JSON.stringify([fleet, plan, buildPreflight(fleet, { sourceKind: "portainer" })])).not.toContain("topsecret");
    expect(plan.notMoved).toEqual(fleet.notMoved);
  });

  it("the plan hash does not depend on sizes or on what is left behind", async () => {
    const hash = async (over: Record<string, unknown>) => planImport(await make(over).source.discover(), { sourceKind: "portainer" }).planHash;
    const base = await hash({});
    expect(await hash({ "/endpoints/1/docker/system/df?type=volume": null, "/registries": [], "/endpoints/1/docker/images/json": [] })).toBe(base);
    expect(await hash({ "/stacks/4/file": { StackFileContent: COMPOSE.replace("8080", "8081").replace("pgdata:/", "other:/") } })).not.toBe(base);
  });

  it("says so when the token's user sees only a part, and warns about an image no registry has", async () => {
    const fleet = await make().source.discover();
    expect(fleet.warnings).toHaveLength(1);
    expect(fleet.services[0].notes!.filter((n) => n.reasonCode === "portainer_local_image").map((n) => n.field)).toEqual(["db.image"]);
    expect((await make({ "/users/me": { Role: 1 } }).source.discover()).warnings).toEqual([]);
  });
});

describe("PortainerSource: connection", () => {
  it("a wrong token fails the check and the probe with the client's own message", async () => {
    const source = new PortainerSource({ get: async () => { throw new Error("Portainer API error 401 (check the access token)"); }, getBytes: async () => Buffer.alloc(0), header: async () => undefined });
    expect(await source.verify()).toEqual({ ok: false, detail: "Portainer API error 401 (check the access token)" });
    await expect(source.probe()).rejects.toThrow("401");
  });

  it("counts the stacks", async () => expect(await make().source.probe()).toEqual({ apps: 0, databases: 0, services: 4, sensitive: null }));
});

describe("PortainerSource.fetchServiceBundle", () => {
  it("reads the values and the config file from the container", async () => {
    const { source, asked } = make();
    const b = await source.fetchServiceBundle("stack-4");
    expect({ ...b!.values }).toEqual({ API_KEY: "topsecret" });
    expect(b!.files).toEqual([{ path: "./files/1-nginx.conf", content: "events {}" }]);
    expect(asked).toContain("/endpoints/1/docker/containers/id-shop-web/archive?path=%2Fetc%2Fnginx%2Fnginx.conf");
  });

  it("asks only about the paths this stack mounts, and keeps a script executable", async () => {
    const { source, asked } = make({}, () => tar("nginx.conf", "#!/bin/sh", "0", "0000755"), pathStat(0o755));
    expect((await source.fetchServiceBundle("stack-4"))!.files).toEqual([{ path: "./files/1-nginx.conf", content: "#!/bin/sh", mode: "0755" }]);
    expect(asked.filter((a) => a.startsWith("HEAD"))).toEqual(["HEAD /endpoints/1/docker/containers/id-shop-web/archive?path=%2Fetc%2Fnginx%2Fnginx.conf"]);
  });

  it("gives the value of a variable compose cannot refer to under the name the compose uses", async () => {
    const stack = { Id: 4, Name: "Shop", Type: 2, EndpointId: 1, Env: [{ name: "discovery.type", value: "single-node" }] };
    const b = await make({ "/stacks/4": stack, "/stacks/4/file": { StackFileContent: "services:\n  web:\n    image: x:1\n    env_file: stack.env\n" } }).source.fetchServiceBundle("stack-4");
    expect({ ...b!.values }).toMatchObject({ DISCOVERY_TYPE: "single-node" });
  });

  it("does not read a file that is too large", async () => {
    const { source, asked } = make({}, undefined, pathStat(0o644, 10_000_000));
    expect((await source.fetchServiceBundle("stack-4"))!.files).toEqual([]);
    expect(asked.some((a) => a.startsWith("/endpoints/1/docker/containers/id-"))).toBe(false);
  });

  it("looks at as many paths of one stack as it does when it reads them all", async () => {
    const mounts = Array.from({ length: 150 }, (_, i) => ({ Type: "bind", Source: `/data/x${i}`, Destination: `/x${i}` }));
    const over = { "/endpoints/1/docker/containers/json?all=1": [container("many", "web", { Mounts: mounts }), container("shop", "web", { Mounts: mounts })] };
    const heads = (asked: string[]) => asked.filter((a) => a.startsWith("HEAD") && a.includes("id-shop-")).sort();
    const [all, one] = [make(over), make(over)];
    await all.source.discover();
    await one.source.fetchServiceBundle("stack-4");
    expect(heads(all.asked)).toHaveLength(100);
    expect(heads(all.asked)).toEqual(heads(one.asked));
  });

  it("a folder is not read as a file, whatever its name", async () => {
    expect((await make({}, undefined, pathStat(0x80000000 + 0o755)).source.fetchServiceBundle("stack-4"))!.files).toEqual([]);
  });

  it("reads no file that is not text", async () => {
    expect((await make({}, () => tar("nginx.conf", "a\u0000b")).source.fetchServiceBundle("stack-4"))!.files).toEqual([]);
  });

  it("the leftovers of compose run do not stand for the service, and a scaled service answers with its first container", async () => {
    const as = (id: string, extra: Record<string, string>) => container("shop", "web", { Id: id, Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web", ...extra } });
    const { source, asked } = make({
      "/endpoints/1/docker/containers/json?all=1": [as("run", { "com.docker.compose.oneoff": "True" }), as("second", { "com.docker.compose.container-number": "2" }), as("first", { "com.docker.compose.container-number": "1" })],
    });
    await source.fetchServiceBundle("stack-4");
    expect(asked).toContain("/endpoints/1/docker/containers/first/archive?path=%2Fetc%2Fnginx%2Fnginx.conf");
  });

  it("leaves out a file it cannot read, so the stack is not created without it", async () => {
    const b = await make({}, () => tar("nginx.conf", "", "5")).source.fetchServiceBundle("stack-4");
    expect(b!.files).toEqual([]);
  });

  it("a reference that is no stack is not read", async () => {
    const { source, asked } = make();
    expect(await source.fetchServiceBundle("../users")).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

describe("firstTarFile", () => {
  it("skips extended headers and refuses links, folders and cut archives", () => {
    const file = tar("a", "hello");
    const pax = tar("p", "20 path=x\n", "x").subarray(0, 1024);
    expect(firstTarFile(Buffer.concat([pax, file]))?.body.toString()).toBe("hello");
    expect(firstTarFile(tar("a", "", "2"))).toBeUndefined();
    expect(firstTarFile(file.subarray(0, 514))).toBeUndefined();
    expect(firstTarFile(Buffer.alloc(1024))).toBeUndefined();
  });
});

describe("parsePathStat", () => {
  it("reads Docker's description of a path, and nothing else", () => {
    expect(parsePathStat(pathStat(0o644, 12))).toEqual({ dir: false, size: 12 });
    expect(parsePathStat(pathStat(0x80000000 + 0o755))).toMatchObject({ dir: true });
    for (const bad of [undefined, "", "!!", Buffer.from("[]").toString("base64"), Buffer.from("null").toString("base64")]) expect(parsePathStat(bad)).toBeUndefined();
  });
});

describe("traefikDomains", () => {
  const rule = (r: string, port = "8080") => ({ "traefik.http.routers.a.rule": r, "traefik.http.services.a.loadbalancer.server.port": port });
  it("reads plain host rules with their port", () => {
    expect(traefikDomains(rule("Host(`Shop.example.com`) || Host(`www.shop.example.com`)"), "web")).toEqual([
      { host: "shop.example.com", https: true, port: 8080, serviceRef: "web" },
      { host: "www.shop.example.com", https: true, port: 8080, serviceRef: "web" },
    ]);
  });
  it("ignores a rule that is not a whole site", () => expect(traefikDomains(rule("Host(`a.example.com`) && PathPrefix(`/api`)"), "web")).toEqual([]));
});
