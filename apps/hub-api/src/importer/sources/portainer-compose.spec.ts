import { parse } from "yaml";
import { transformServiceCompose } from "../import-service-map";
import { prepareStackCompose, publishedRange, type SourceMember, type StackCompose } from "./portainer-compose";

type Doc = { services: Record<string, Record<string, unknown>>; volumes?: Record<string, unknown> };

const run = (raw: string, env: Record<string, string> = {}, members: Record<string, SourceMember> = {}): StackCompose => {
  const r = prepareStackCompose(raw, { envNames: new Set(Object.keys(env)), envValue: (n) => env[n], members: new Map(Object.entries(members)) });
  if ("refused" in r) throw new Error(`refused: ${r.refused.reasonCode}`);
  return r;
};
const doc = (r: StackCompose): Doc => parse(r.compose) as Doc;
const refusal = (raw: string): string | undefined => {
  const r = prepareStackCompose(raw, { envNames: new Set(), members: new Map() });
  return "refused" in r ? r.refused.reasonCode : undefined;
};
const codes = (r: StackCompose): string[] => r.notes.map((n) => `${n.field}:${n.reasonCode}`);

describe("prepareStackCompose: variables", () => {
  it("writes the stack's variables into a service that takes them from stack.env, and keeps its own", () => {
    const r = run("services:\n  web:\n    image: nginx:1.29\n    env_file: stack.env\n    environment:\n      MODE: prod\n", { DB_URL: "secret-value", MODE: "dev" });
    expect(doc(r).services.web.environment).toEqual({ MODE: "prod", DB_URL: "${DB_URL}" });
    expect(doc(r).services.web.env_file).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("secret-value");
  });

  it("turns a name without a value into a reference, and leaves out one the stack does not have", () => {
    const r = run("services:\n  web:\n    image: nginx:1.29\n    environment:\n      - TOKEN\n      - UNKNOWN\n      - A=b=c\n", { TOKEN: "x" });
    expect(doc(r).services.web.environment).toEqual({ TOKEN: "${TOKEN}", A: "b=c" });
  });

  it("keeps a variable compose cannot refer to by its own name", () => {
    const r = run("services:\n  es:\n    image: x:1\n    env_file: stack.env\n  b:\n    image: x:1\n    environment: ['discovery.type']\n    command: '${DISCOVERY_TYPE:-none}'\n", { "discovery.type": "single-node" });
    expect(doc(r).services.es.environment).toEqual({ "discovery.type": "${DISCOVERY_TYPE_2}" });
    expect(doc(r).services.b.environment).toEqual({ "discovery.type": "${DISCOVERY_TYPE_2}" });
    expect(r.aliases).toEqual({ DISCOVERY_TYPE_2: "discovery.type" });
    expect(r.emptyVars).toEqual([]);
  });

  it("names the variables that are empty at the source, except those with a default", () => {
    const r = run('services:\n  web:\n    image: "nginx:${TAG:-1.29}"\n    command: "run ${MISSING} $$HOME"\n');
    expect(r.emptyVars).toEqual(["MISSING"]);
  });

  it("reports an env file Portainer does not give", () => {
    expect(codes(run("services:\n  web:\n    image: nginx:1.29\n    env_file: [stack.env, ./prod.env]\n"))).toEqual(["web.env_file:portainer_env_file"]);
  });
});

describe("prepareStackCompose: names and ports", () => {
  it("keeps a container name as an alias on every network of the service", () => {
    const r = run("services:\n  db:\n    image: postgres:17\n    container_name: shop-db\n    networks: [back]\n  web:\n    image: nginx:1.29\n    container_name: shop-web\nnetworks:\n  back: {}\n");
    expect(doc(r).services.db.networks).toEqual({ back: { aliases: ["shop-db"] } });
    expect(doc(r).services.web.networks).toEqual({ default: { aliases: ["shop-web"] } });
    expect(doc(r).services.db.container_name).toBeUndefined();
  });

  it.each([
    ["the name of another service", "container_name: web"],
    ["a reserved name", "container_name: tugra-db"],
    ["a variable", 'container_name: "${NAME}"'],
    ["a service on the host network", "container_name: shop-db\n    network_mode: host"],
  ])("does not give %s as an alias", (_n, line) => {
    const r = run(`services:\n  db:\n    image: postgres:17\n    ${line}\n  web:\n    image: nginx:1.29\n`, { NAME: "x" });
    expect(codes(r)).toContain("db.container_name:portainer_container_name_lost");
    expect(JSON.stringify(doc(r))).not.toContain("aliases");
  });

  it("drops only the ports Tugra's proxy uses, also when a variable names them", () => {
    const r = run('services:\n  web:\n    image: nginx:1.29\n    ports:\n      - "8080:80"\n      - "${HTTP}:80"\n      - "127.0.0.1:9000:9000"\n      - target: 443\n        published: 443\n      - 3000\n', { HTTP: "80" });
    expect(doc(r).services.web.ports).toEqual(["8080:80", "127.0.0.1:9000:9000", "3000"]);
    expect(r.notes.filter((n) => n.reasonCode === "portainer_proxy_port").map((n) => n.reasonParams)).toEqual([{ port: "80" }, { port: "443" }]);
  });

  it.each([
    ["8080:80", [8080, 8080]],
    ["80-90:80-90/tcp", [80, 90]],
    ["127.0.0.1:53:53/udp", [53, 53]],
    ["[::1]:81:80", [81, 81]],
    ["80", null],
    [{ target: 80 }, null],
    [{ target: 80, published: "443" }, [443, 443]],
  ])("reads the host port of %j", (entry, range) => expect(publishedRange(entry)).toEqual(range));
});

describe("prepareStackCompose: volumes", () => {
  const members: Record<string, SourceMember> = {
    web: {
      containerId: "c1",
      mounts: [
        { type: "bind", source: "/data/compose/4/html", destination: "/usr/share/nginx/html" },
        { type: "bind", source: "/data/compose/4/nginx.conf", destination: "/etc/nginx/nginx.conf" },
        { type: "volume", name: "shop_Cache.1", destination: "/cache" },
      ],
    },
  };

  it("replaces a relative folder with the path the container really mounts", () => {
    expect(doc(run("services:\n  web:\n    image: nginx:1.29\n    volumes: ['./html:/usr/share/nginx/html:ro']\n", {}, members)).services.web.volumes).toEqual(["/data/compose/4/html:/usr/share/nginx/html:ro"]);
  });

  it("carries a config file, relative or absolute, as a file read from the container", () => {
    const r = run("services:\n  web:\n    image: nginx:1.29\n    volumes:\n      - /opt/shop/nginx.conf:/etc/nginx/nginx.conf:ro\n", {}, members);
    expect(r.files).toEqual([{ path: "./files/1-nginx.conf", service: "web", containerId: "c1", target: "/etc/nginx/nginx.conf" }]);
    expect(doc(r).services.web.volumes).toEqual(["./files/1-nginx.conf:/etc/nginx/nginx.conf:ro"]);
  });

  it("never turns a sensitive path or the docker socket into a config file", () => {
    const r = run("services:\n  web:\n    image: nginx:1.29\n    volumes: ['/var/run/docker.sock:/var/run/docker.sock', '/etc/shadow:/x/shadow.conf']\n", {}, members);
    expect(r.files).toEqual([]);
    expect(doc(r).services.web.volumes).toEqual(["/var/run/docker.sock:/var/run/docker.sock", "/etc/shadow:/x/shadow.conf"]);
  });

  const bound = (source: string, destination: string, stat?: { dir: boolean; size: number }): Record<string, SourceMember> => ({ web: { containerId: "c1", mounts: [{ type: "bind", source, destination, ...(stat ? { stat } : {}) }] } });

  it("the container says what is a file: a name without an ending is carried, a folder named like a file is not", () => {
    const file = run("services:\n  web:\n    image: caddy:2\n    volumes: ['./Caddyfile:/etc/caddy/Caddyfile']\n", {}, bound("/data/compose/4/Caddyfile", "/etc/caddy/Caddyfile", { dir: false, size: 40 }));
    expect(file.files).toEqual([{ path: "./files/1-Caddyfile", service: "web", containerId: "c1", target: "/etc/caddy/Caddyfile" }]);
    const folder = run("services:\n  web:\n    image: x:1\n    volumes: ['./site.html:/www/site.html']\n", {}, bound("/data/compose/4/site.html", "/www/site.html", { dir: true, size: 0 }));
    expect(folder.files).toEqual([]);
    expect(doc(folder).services.web.volumes).toEqual(["/data/compose/4/site.html:/www/site.html"]);
  });

  it("a file too large to carry stays missing, so the stack is not created without it", () => {
    const r = run("services:\n  web:\n    image: x:1\n    volumes: ['./app.db:/data/app.db']\n", {}, bound("/data/compose/4/app.db", "/data/app.db", { dir: false, size: 10_000_000 }));
    expect(codes(r)).toEqual(["web.volumes:portainer_file_too_large"]);
    expect(r.files).toEqual([{ path: "./files/1-app.db", service: "web", containerId: "c1", target: "/data/app.db", unread: true }]);
    const t = transformServiceCompose({ svc: { sourceRef: "stack-4", name: "shop", memberApps: [], memberDbs: [] }, raw: r.compose, bundle: { values: {}, files: [] } });
    expect([t.verdict, t.neededFiles]).toEqual(["skipped", ["files/1-app.db"]]);
  });

  it("says that a file the container could write to is read-only afterwards", () => {
    const small = (mode: string) => codes(run(`services:\n  web:\n    image: x:1\n    volumes: ['./acme.json:/acme.json${mode}']\n`, {}, bound("/data/compose/4/acme.json", "/acme.json", { dir: false, size: 40 })));
    expect(small("")).toEqual(["web.volumes:portainer_file_read_only"]);
    expect(small(":ro")).toEqual([]);
  });

  it("reads a mount whose source is written with a variable as what the container really mounts", () => {
    const r = run("services:\n  web:\n    image: x:1\n    volumes: ['${CONFIG_DIR}/app:/config', '${X:-./cache}:/cache:ro', '${VOL}:/files']\nvolumes:\n  files: {}\n", { CONFIG_DIR: "/opt/conf", VOL: "files" }, {
      web: { containerId: "c1", mounts: [{ type: "bind", source: "/opt/conf/app", destination: "/config" }, { type: "bind", source: "/data/compose/4/cache", destination: "/cache" }, { type: "volume", name: "shop_files", destination: "/files" }] },
    });
    expect(doc(r).services.web.volumes).toEqual(["web-config:/config", "web-cache:/cache:ro", "files:/files"]);
    expect({ ...r.sourceVolumes }).toEqual({ files: "shop_files" });
    expect(transformServiceCompose({ svc: { sourceRef: "stack-4", name: "shop", memberApps: [], memberDbs: [] }, raw: r.compose }).gate).toBe("ok");
  });

  it("never shows the value of a variable a mount is written with", () => {
    const r = run("services:\n  web:\n    image: x:1\n    volumes: ['/srv/${SECRET}:/data', '/mnt/${SECRET}/in:/in', './c.conf:/etc/${SECRET}/c.conf', '/etc/${SECRET}:/sys', '/var/${SECRET}']\n", { SECRET: "s3cr3t" }, {
      web: { containerId: "c1", mounts: [
        { type: "bind", source: "/srv/s3cr3t", destination: "/data" }, { type: "bind", source: "/mnt/s3cr3t/in", destination: "/in" }, { type: "bind", source: "/data/compose/4/c.conf", destination: "/etc/s3cr3t/c.conf" },
        { type: "bind", source: "/etc/s3cr3t", destination: "/sys" }, { type: "volume", name: "ab".repeat(32), destination: "/var/s3cr3t" },
      ] },
    });
    const { files, ...rest } = r;
    expect(JSON.stringify(rest)).not.toContain("s3cr3t");
    expect(files.map((f) => f.path)).toEqual(["./files/1-c.conf"]);
    expect(r.notes.filter((n) => n.reasonCode === "portainer_folder_volume").map((n) => n.reasonParams)).toEqual([{ path: "/srv/${SECRET}" }, { path: "/mnt/${SECRET}/in" }]);
  });

  it("stops the stack at one single file more than it can carry", () => {
    const at = Array.from({ length: 17 }, (_, i) => `/data/x/${i}.conf`);
    const r = run(`services:\n  web:\n    image: x:1\n    volumes: ${JSON.stringify(at.map((p) => `${p}:${p}:ro`))}\n`, {}, { web: { containerId: "c1", mounts: at.map((p) => ({ type: "bind", source: p, destination: p })) } });
    expect(codes(r)).toEqual(["web.volumes:portainer_too_many_files"]);
    expect(r.files.filter((f) => f.unread).map((f) => f.target)).toEqual(["/data/x/16.conf"]);
  });

  it("warns when a carried file is inside a mounted folder", () => {
    const r = run("services:\n  web:\n    image: x:1\n    volumes: ['./conf:/etc/app:ro', './conf/app.conf:/x/app.conf:ro']\n", {}, { web: { containerId: "c1", mounts: [{ type: "bind", source: "/data/compose/4/conf", destination: "/etc/app" }, { type: "bind", source: "/data/compose/4/conf/app.conf", destination: "/x/app.conf" }] } });
    expect(r.notes.map((n) => [n.reasonCode, n.reasonParams])).toEqual([["portainer_file_in_folder", { path: "/data/compose/4/conf/app.conf", parent: "/data/compose/4/conf" }]]);
  });

  it("warns when a mounted folder is inside another one, because they become two volumes", () => {
    const r = run("services:\n  a:\n    image: x:1\n    volumes: ['/opt/app:/app']\n  b:\n    image: x:1\n    volumes: ['/opt/app/data:/data', '/opt/application:/other']\n");
    expect(r.notes.filter((n) => n.reasonCode === "portainer_nested_folder").map((n) => n.reasonParams)).toEqual([{ path: "/opt/app/data", parent: "/opt/app" }]);
  });

  it("says so when a volume without a name is at a path it cannot carry", () => {
    const r = run("services:\n  web:\n    image: x:1\n", {}, { web: { containerId: "c1", mounts: [{ type: "volume", name: "ab".repeat(32), destination: "/var/lib/My Server" }] } });
    expect(codes(r)).toEqual(["web.volumes:portainer_unnamed_volume_left"]);
    expect(doc(r).services.web.volumes).toBeUndefined();
  });

  it("makes one volume of a folder in /opt, /srv or /home, shared by the services that mount it", () => {
    const r = run("services:\n  web:\n    image: x:1\n    volumes: ['/opt/shop/data:/data:ro']\n  zed:\n    image: x:1\n    volumes: [{ type: bind, source: /opt/shop/data/, target: /files }]\n");
    expect(doc(r).services.web.volumes).toEqual(["web-data:/data:ro"]);
    expect(doc(r).services.zed.volumes).toEqual([{ type: "volume", source: "web-data", target: "/files" }]);
    expect(codes(r)).toEqual(["volume:web-data:portainer_folder_volume"]);
    expect(transformServiceCompose({ svc: { sourceRef: "stack-4", name: "shop", memberApps: [], memberDbs: [] }, raw: r.compose }).gate).toBe("ok");
  });

  it("a config file no container can give is never made a volume", () => {
    const r = run("services:\n  web:\n    image: x:1\n    volumes: ['/opt/shop/app.conf:/etc/app.conf']\n");
    expect(doc(r).services.web.volumes).toEqual(["/opt/shop/app.conf:/etc/app.conf"]);
  });

  it("names the volumes nobody named, so that their data moves", () => {
    const id = "ab".repeat(32);
    const at = (destination: string, name = id) => ({ type: "volume", name, destination });
    const r = run("services:\n  db:\n    image: postgres:17\n  q:\n    image: x:1\n    volumes: ['/var/lib/q', 'named:/named']\nvolumes:\n  named: {}\n", {}, {
      db: { containerId: "c1", mounts: [at("/var/lib/postgresql/data")] },
      q: { containerId: "c2", mounts: [at("/var/lib/q", "cd".repeat(32)), at("/named", "shop_named")] },
    });
    expect(doc(r).services.db.volumes).toEqual(["db-data:/var/lib/postgresql/data"]);
    expect(doc(r).services.q.volumes).toEqual(["named:/named", "q-q:/var/lib/q"]);
    expect({ ...r.sourceVolumes }).toEqual({ "db-data": id, "q-q": "cd".repeat(32), named: "shop_named" });
    expect(codes(r)).toEqual(["volume:db-data:portainer_unnamed_volume", "volume:q-q:portainer_unnamed_volume"]);
    const t = transformServiceCompose({ svc: { sourceRef: "stack-4", name: "shop", memberApps: [], memberDbs: [] }, raw: r.compose });
    expect(t.volumes.map((v) => [v.key, v.policy])).toEqual([["db-data", "copy"], ["named", "copy"], ["q-q", "copy"]]);
  });

  it("renames a volume the data step cannot address, everywhere, and remembers which docker volume holds its data", () => {
    const r = run("services:\n  web:\n    image: nginx:1.29\n    volumes: ['Cache.1:/cache']\nvolumes:\n  Cache.1: {}\n", {}, members);
    expect(doc(r).services.web.volumes).toEqual(["cache-1:/cache"]);
    expect(Object.keys(doc(r).volumes!)).toEqual(["cache-1"]);
    expect({ ...r.sourceVolumes }).toEqual({ "cache-1": "shop_Cache.1" });
  });
});

describe("prepareStackCompose: stacks that cannot be moved", () => {
  it.each([
    ["include: [other.yml]\nservices:\n  a:\n    image: x:1\n", "portainer_compose_include"],
    ["services:\n  a:\n    extends:\n      file: base.yml\n      service: a\n", "portainer_compose_include"],
    ["services:\n  a:\n    image: x:1\nconfigs:\n  c:\n    file: ./c.conf\n", "portainer_compose_files"],
    ["services:\n  a:\n    build: .\n", "portainer_build"],
  ])("%j", (raw, code) => expect(refusal(raw)).toBe(code));

  it("leaves a file that is no compose document to the shared transform's own refusal", () => {
    expect(run("just text").compose).toBe("just text");
    expect(run("services: [").compose).toBe("services: [");
  });
});

describe("the prepared compose through the shared transform", () => {
  const svc = { sourceRef: "stack-4", name: "shop", memberApps: [], memberDbs: [], keepPorts: true as const };
  const raw = "services:\n  web:\n    image: nginx:1.29\n    container_name: shop-web\n    ports: ['8080:80']\n    env_file: stack.env\n    volumes: ['data:/data']\nvolumes:\n  data: {}\n";

  it("passes the safety gate with its ports, aliases and variables", () => {
    const prepared = run(raw, { API_KEY: "v" });
    const r = transformServiceCompose({ svc, raw: prepared.compose, bundle: { values: { API_KEY: "v" } } });
    expect(r.gate).toBe("ok");
    expect(r.env).toMatchObject({ API_KEY: "v" });
    const web = (parse(r.compose) as Doc).services.web;
    expect(web.ports).toEqual(["8080:80"]);
    expect(web.networks).toEqual({ default: { aliases: ["shop-web"] } });
  });

  it("a password written into one service does not replace the stack's variable of that name in another", () => {
    const env = { DB_PASSWORD: "from-the-stack" };
    const p = run("services:\n  a:\n    image: x:1\n    env_file: stack.env\n    environment: { DB_PASSWORD: its-own }\n  b:\n    image: x:1\n    env_file: stack.env\n", env);
    const r = transformServiceCompose({ svc: { ...svc, envNames: ["DB_PASSWORD"] }, raw: p.compose, bundle: { values: env } });
    const s = (parse(r.compose) as Doc).services;
    expect([s.a.environment, s.b.environment]).toEqual([{ DB_PASSWORD: "${A_DB_PASSWORD}" }, { DB_PASSWORD: "${DB_PASSWORD}" }]);
    expect({ ...r.env }).toEqual({ A_DB_PASSWORD: "its-own", DB_PASSWORD: "from-the-stack" });
  });

  it("a password written into one service does not become the default another service falls back to", () => {
    const p = run("services:\n  a:\n    image: x:1\n    environment: { DB_PASSWORD: its-own }\n  b:\n    image: x:1\n    environment: { DB_PASSWORD: '${DB_PASSWORD:-other}' }\n");
    const s = (parse(transformServiceCompose({ svc: { ...svc, envNames: p.refs }, raw: p.compose, bundle: { values: {} } }).compose) as Doc).services;
    expect([s.a.environment, s.b.environment]).toEqual([{ DB_PASSWORD: "${A_DB_PASSWORD}" }, { DB_PASSWORD: "${DB_PASSWORD:-other}" }]);
  });

  it("a source without keepPorts loses its ports, as before", () => {
    const r = transformServiceCompose({ svc: { ...svc, keepPorts: undefined }, raw });
    expect((parse(r.compose) as Doc).services.web.ports).toBeUndefined();
    expect(r.dropped.map((d) => d.field)).toContain("web.ports");
  });
});
