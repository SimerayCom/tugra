import { execFileSync } from "node:child_process";
import {
  aliasedVolumes,
  buildBoxCensusScript,
  buildDbClientsScript,
  buildGuardInstallScript,
  buildGuardReadScript,
  buildPinCheckScript,
  buildPinScript,
  buildUnpinScript,
  dbProxyOf,
  guardLoop,
  hasBackgroundSignal,
  holdersOf,
  itemOfCtr,
  parseBoxCensus,
  parseCensusHead,
  parseDbClients,
  parseGuardRead,
  parsePins,
  pinName,
  portHolders,
  readBoxCensus,
  strandedCoolify,
} from "./inplace-guard";

const H = (c: string): string => c.repeat(64);
const vol = (v: string) => `/var/lib/docker/volumes/${v}/_data`;
const ctr = (id: string, name: string, o: { running?: boolean; managed?: boolean; ctype?: string; pr?: string; routed?: boolean; image?: string; restart?: string } = {}) =>
  `TUGRA_IP_BOX|${id}|/${name}|${o.running ?? true}|${o.image ?? "img:1"}|${o.restart ?? "unless-stopped"}|${o.managed === false ? "" : "true"}|${o.ctype ?? "application"}|${o.pr ?? ""}|${o.routed ? "true" : ""}|`;

const CENSUS = [
  ctr(H("a"), "webuuid-20261125T101010", { routed: true }),
  `TUGRA_IP_BOXN|${H("a")}|coolify|10.0.1.2|webuuid-20261125T101010,webuuid`,
  ctr(H("b"), "pguuid", { ctype: "database", running: false }),
  `TUGRA_IP_BOXM|${H("b")}|volume|pguuid-data|${vol("pguuid-data")}|true`,
  `TUGRA_IP_BOXN|${H("b")}|coolify|10.0.1.3|pguuid,pg-main`,
  // Coolify starts a database's public proxy from a compose file with no labels at all (StartDatabaseProxy)
  ctr(H("c"), "pguuid-proxy", { ctype: "", image: "nginx:stable-alpine", managed: false }),
  `TUGRA_IP_BOXP|${H("c")}|5433`,
  ctr(H("d"), "tugra_db_db1", { managed: false, ctype: "" }),
  `TUGRA_IP_BOXM|${H("d")}|volume|tugra_dbv_db1|${vol("tugra_dbv_db1")}|true`,
  ctr(H("e"), "reader", { managed: false }),
  `TUGRA_IP_BOXM|${H("e")}|bind||${vol("pguuid-data")}/sub|false`,
  ctr(H("f"), "shop-pr-3", { pr: "3", routed: true }),
  ctr(H("1"), "coolify-proxy", { ctype: "", routed: true }),
  ctr(H("2"), "deploy-x", { image: "ghcr.io/coollabsio/coolify-helper:1.0.8", ctype: "" }),
  "TUGRA_IP_BOXV|pguuid-data|" + vol("pguuid-data") + "|",
  "TUGRA_IP_BOXV|tugra_dbv_db1|" + vol("tugra_dbv_db1") + "|" + vol("pguuid-data"),
  "TUGRA_IP_BOX_END",
].join("\n");

describe("the census", () => {
  it("reads every container (labels, mounts with their access, ports, addresses) and every volume with what it is an alias of", () => {
    const c = parseBoxCensus(CENSUS)!;
    expect(c.ctrs).toHaveLength(8);
    expect(c.ctrs[0]).toMatchObject({ name: "webuuid-20261125T101010", running: true, managed: true, routed: true, nets: [{ net: "coolify", ip: "10.0.1.2", aliases: ["webuuid-20261125T101010", "webuuid"] }] });
    expect(c.volumes.get("tugra_dbv_db1")).toEqual({ name: "tugra_dbv_db1", mountpoint: vol("tugra_dbv_db1"), device: vol("pguuid-data") });
  });
  it("is unreadable when cut, failed, or when a container line cannot be read (a container nobody could see is never judged harmless)", () => {
    expect(parseBoxCensus(CENSUS.replace("TUGRA_IP_BOX_END", ""))).toBeNull();
    expect(parseBoxCensus("TUGRA_IP_BOX|FAIL\nTUGRA_IP_BOX_END")).toBeNull();
    expect(parseBoxCensus(`TUGRA_IP_BOX|${H("a")}|/x|true\nTUGRA_IP_BOX_END`)).toBeNull();
    expect(parseBoxCensus(`${CENSUS}…(truncated)`)).toBeNull();
  });
  it("never asks docker for an environment, and only reads", () => {
    const s = buildBoxCensusScript("0123456789abcdef");
    expect(s).not.toMatch(/\.Config\.Env|docker\s+(rm|stop|kill|exec|run|create|update)\b/);
    expect(() => buildBoxCensusScript("../x")).toThrow();
  });

});

describe("who else writes to the data", () => {
  const c = parseBoxCensus(CENSUS)!;
  it("an alias of the volume counts (Tugra's own or anyone's), a read-only mount does not, a stopped container does not", () => {
    expect(holdersOf(c, { volumes: ["pguuid-data"], binds: [] })).toEqual(["tugra_db_db1"]);
    expect(holdersOf(c, { volumes: ["pguuid-data"], binds: [] }, (x) => x.name === "tugra_db_db1")).toEqual([]);
  });
  it("a bind of the volume's directory (or below it) that writes counts", () => {
    const w = parseBoxCensus(CENSUS.replace(`${vol("pguuid-data")}/sub|false`, `${vol("pguuid-data")}/sub|true`))!;
    expect(holdersOf(w, { volumes: ["pguuid-data"], binds: [] })).toEqual(["reader", "tugra_db_db1"]);
  });
  it("who publishes a host port", () => {
    expect(portHolders(c, 5433)).toEqual(["pguuid-proxy"]);
    expect(portHolders(c, 5433, new Set([H("c")]))).toEqual([]);
  });
});

describe("what the switch would strand", () => {
  const c = parseBoxCensus(CENSUS)!;
  const items = [{ itemRef: "app:s:webuuid", name: "web", uuid: "webuuid", kind: "application" as const, active: true }, { itemRef: "database:s:pguuid", name: "main", uuid: "pguuid", kind: "database" as const, active: true }];
  it("a preview Coolify serves and a deploy that runs now, never Coolify's own proxy or a moved item (a database's public proxy belongs to it)", () => {
    expect(strandedCoolify(c, items)).toEqual([
      { name: "shop-pr-3", reason: "preview" },
      { name: "deploy-x", reason: "deploying" },
    ]);
    expect(itemOfCtr("pguuid-proxy", items)?.itemRef).toBe("database:s:pguuid");
  });
  it("a routed Coolify container of no item is named", () => {
    expect(strandedCoolify(c, items.slice(1))).toContainEqual({ name: "webuuid-20261125T101010", reason: "not_moved" });
  });
  it("finds a database's public port proxy with its recorded identity, though it carries no Coolify label", () => {
    expect(c.ctrs.find((x) => x.name === "pguuid-proxy")?.managed).toBe(false);
    expect(dbProxyOf(c, "pguuid")).toEqual({ id: H("c"), name: "pguuid-proxy", image: "nginx:stable-alpine", restart: "unless-stopped", running: true, ports: [5433] });
    expect(dbProxyOf(c, "nope")).toBeNull();
  });
});

describe("live clients", () => {
  it("are read inside the container with its own login, addresses only; an unread database is null, never 'no clients'", () => {
    const s = buildDbClientsScript([{ ctr: { id: H("b"), name: "pguuid", image: "postgres:16" }, engine: "POSTGRES" }]);
    expect(s).toContain("pg_stat_activity");
    expect(s).not.toMatch(/\.Config\.Env|printenv|query\b.*from pg_stat_activity/);
    const m = parseDbClients(`TUGRA_IP_DBCL|${H("b")}|10.0.1.2\nTUGRA_IP_DBCL|${H("b")}|10.0.1.2\nTUGRA_IP_DBCL_END|${H("b")}|ok\nTUGRA_IP_DBCL_END|${H("c")}|failed`, [H("b"), H("c"), H("d")]);
    expect(m.get(H("b"))).toEqual(["10.0.1.2"]);
    expect(m.get(H("c"))).toBeNull();
    expect(m.get(H("d"))).toBeNull();
  });
});

describe("the guard", () => {
  const bash = (script: string): string => execFileSync("bash", ["-c", script], { encoding: "utf8" });
  it("stops exactly the Coolify copies of the moved resources: the resource, its deploys, its public proxy, its previews, a service's parts and a prefixed app; never anything named tugra", () => {
    const loop = guardLoop({ uuids: ["abc123"], prefixes: ["shop"] }, "tk1");
    const fn = loop.slice(loop.indexOf("moved() {"), loop.indexOf("block() {"));
    const probe = (name: string) => bash(`${fn}\nmoved ${JSON.stringify(name)} && echo yes || echo no`).trim();
    for (const n of ["abc123", "abc123-20261127T101010", "abc123-proxy", "abc123-pr-4", "db-abc123", "shop-1732000000"]) expect([n, probe(n)]).toEqual([n, "yes"]);
    for (const n of ["abc1234", "xabc123", "tugra_abc123", "tugra-abc123-1", "shop-web", "other"]) expect([n, probe(n)]).toEqual([n, "no"]);
  });
  it("stops a database's public port proxy, which has no Coolify label, by its exact name only; any other unlabelled container is left alone", () => {
    const loop = guardLoop({ uuids: ["abc123"] }, "tk1");
    const fns = loop.slice(loop.indexOf("moved() {"), loop.indexOf("( while"));
    // a fake docker: two containers with no label (the proxy, a stranger) and one labelled deploy; `block` is the only thing that acts
    const docker = `docker() { case "$1" in ps) printf '%s\\n' 'id1|abc123-proxy|' 'id2|abc123-sidecar|' 'id3|abc123-2026|true' 'id4|tugra_abc123|true' ;; update) : ;; stop) echo "stopped $4" >&3 ;; esac; }`;
    const out = bash(`exec 3>&1\n${docker}\n${fns.replace(/>> \/state\/hits-tk1/, ">/dev/null")}\nsweep; true`);
    expect(out.trim().split("\n").sort()).toEqual(["stopped id1", "stopped id3"]);
    expect(loop).toContain("docker events --filter type=container --filter event=start --format");
    expect(loop).not.toContain("--filter label=coolify.managed=true");
  });
  it("only stops and sets restart no; it is the agent's own image, never pulled, no network; names only are written down", () => {
    const loop = guardLoop({ uuids: ["abc123"] }, "tk1");
    expect(loop).toContain('docker update --restart=no "$1"');
    expect(loop).toMatch(/docker stop -t 30 "\$1"/);
    expect(loop).not.toMatch(/docker\s+(rm|kill|prune|rmi|exec|run|create|start)\b/);
    const install = buildGuardInstallScript({ uuids: ["abc123"] }, "tk1");
    expect(install).toContain("--pull never");
    expect(install).toContain("--network none");
    expect(install).toContain('"$IMG"');
    expect(() => buildGuardInstallScript({ uuids: ["a b"] }, "tk1")).toThrow();
    expect(() => buildGuardInstallScript({ uuids: [] }, "tk1")).toThrow();
  });
  it("reads what it stopped for this takeover only", () => {
    expect(buildGuardReadScript("tk1")).toContain("/state/hits-tk1");
    expect(parseGuardRead("TUGRA_IP_GUARD|true\nTUGRA_IP_GHIT|2026-11-27T10:10:10Z|abc123-20261127T101010\nTUGRA_IP_GHIT|bad|x")).toEqual({ running: true, hits: [{ at: "2026-11-27T10:10:10Z", name: "abc123-20261127T101010" }] });
    expect(parseGuardRead("TUGRA_IP_GUARD|absent")).toEqual({ running: false, hits: [] });
    expect(parseGuardRead("")).toBeNull();
  });
});

describe("the pins", () => {
  it("mount the Coolify volume by name in a created, never started container of the agent's image; removed only by their own label", () => {
    const p = buildPinScript(["pguuid-data"]);
    expect(p).toContain("docker create");
    expect(p).toContain('-v "$1:/pinned:ro"');
    expect(p).toContain("--pull never");
    expect(p).not.toMatch(/docker\s+(start|run|rm)\b/);
    expect(p).toContain(`pin 'pguuid-data' '${pinName("pguuid-data")}'`);
    expect(buildUnpinScript(["pguuid-data"])).toContain(`[ "$have" = "volume-pin|$1" ]`);
    expect(buildPinCheckScript(["pguuid-data"])).not.toMatch(/docker\s+(create|rm)\b/);
    expect(parsePins("TUGRA_IP_PIN|pguuid-data|ok", ["pguuid-data"])?.get("pguuid-data")).toBe("ok");
    expect(parsePins("", ["pguuid-data"])).toBeNull();
    expect(pinName("x")).toMatch(/^tugra-pin-[0-9a-f]{20}$/);
  });
  it("the cleanup pins every Coolify volume an alias points into, never Tugra's own", () => {
    expect(aliasedVolumes(parseBoxCensus(CENSUS)!)).toEqual(["pguuid-data"]);
  });
});

describe("background work, by variable names only", () => {
  it("a queue, a scheduler, a mailer or a message bus is background work; a plain web app is not", () => {
    expect(hasBackgroundSignal(["MAIL_HOST"])).toBe(true);
    expect(hasBackgroundSignal(["QUEUE_CONNECTION"])).toBe(true);
    expect(hasBackgroundSignal(["celery_broker_url"])).toBe(true);
    expect(hasBackgroundSignal(["APP_URL", "DATABASE_URL", "PORT", "NODE_ENV"])).toBe(false);
    expect(hasBackgroundSignal(["EMAIL_VERIFIED_COLUMN"])).toBe(false);
  });
});

describe("the census of a big box", () => {
  const bash = (script: string): string => execFileSync("bash", ["-c", script], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  /** The agent's own cap: at most 64 KiB of output, then a truncation note. */
  const capped = (out: string): string => (Buffer.byteLength(out) > 64 * 1024 ? `${Buffer.from(out).subarray(0, 64 * 1024).toString("latin1")}\n…(truncated)` : out);
  /** A fake docker of `n` containers, each with a volume mount, a bind mount and a network with aliases (about a kilobyte each, like a real one). */
  const fakeDocker = (n: number): string =>
    [
      "docker() {",
      '  case "$1" in',
      `    ps) i=0; while [ $i -lt ${n} ]; do printf '%064x\\n' $i; i=$((i+1)); done ;;`,
      "    inspect) shift 3; for id in \"$@\"; do",
      "      printf 'TUGRA_IP_BOX|%s|/ctr-%s|true|registry.example.com/team/image-with-a-long-name:1.2.3|unless-stopped|true|application||true|\\n' $id ${id: -6}",
      "      printf 'TUGRA_IP_BOXM|%s|volume|vol-%s|/var/lib/docker/volumes/vol-%s/_data|true\\n' $id ${id: -6} ${id: -6}",
      "      printf 'TUGRA_IP_BOXM|%s|bind||/srv/app/%s/a/fairly/long/host/folder/name/that/apps/use|true\\n' $id ${id: -6}",
      "      printf 'TUGRA_IP_BOXN|%s|coolify|10.0.%s|ctr-%s,%s,alias-one,alias-two\\n' $id 1.2 ${id: -6} ${id: -12}",
      "    done ;;",
      "    volume) case \"$2\" in ls) echo vol-a ;; inspect) echo 'TUGRA_IP_BOXV|vol-a|/var/lib/docker/volumes/vol-a/_data|' ;; esac ;;",
      "  esac",
      "}",
    ].join("\n");
  it("one command never returns the whole of it, so it is read page by page: every container is there, checked against the size and the checksum", async () => {
    const docker = fakeDocker(150);
    const once = capped(bash(`${docker}\n${buildBoxCensusScript("00000000000000aa").replace(/^if \[ "\$SZ" -le \d+ \]/m, 'if [ "$SZ" -le 999999999 ]')}`));
    // what one command of the old kind would have returned: cut, so nothing could be judged
    expect(once).toContain("…(truncated)");
    const scripts: string[] = [];
    const census = await readBoxCensus(async (s) => {
      scripts.push(s);
      return capped(bash(`${docker}\n${s}`));
    }, "00000000000000ab");
    expect(census?.ctrs).toHaveLength(150);
    expect(census?.ctrs[149].mounts).toHaveLength(2);
    expect(census?.volumes.get("vol-a")).toBeDefined();
    expect(scripts.filter((s) => s.includes("TUGRA_IP_BOXPG")).length).toBeGreaterThan(1);
    // the snapshot is gone once read
    expect(bash("ls /tmp/tugra-census-00000000000000ab 2>/dev/null || echo none").trim()).toBe("none");
  });
  it("a small box rides in one command", async () => {
    const scripts: string[] = [];
    const census = await readBoxCensus(async (s) => {
      scripts.push(s);
      return bash(`${fakeDocker(3)}\n${s}`);
    }, "00000000000000ac");
    expect(census?.ctrs).toHaveLength(3);
    expect(scripts).toHaveLength(1);
  });
  it("a page that is cut, missing or altered makes the whole census unreadable (never a partial box)", async () => {
    const docker = fakeDocker(150);
    const run = (s: string) => capped(bash(`${docker}\n${s}`));
    let n = 0;
    expect(await readBoxCensus(async (s) => (s.includes("TUGRA_IP_BOXPG") && ++n === 2 ? "TUGRA_IP_BOXPG|gone" : run(s)), "00000000000000ad")).toBeNull();
    n = 0;
    expect(await readBoxCensus(async (s) => (s.includes("TUGRA_IP_BOXPG") && ++n === 1 ? null : run(s)), "00000000000000ae")).toBeNull();
    // a page whose bytes differ from the snapshot fails the checksum
    expect(
      await readBoxCensus(async (s) => {
        const o = run(s);
        return s.includes("TUGRA_IP_BOXPG") && s.includes("tail -c +1 ") ? o.replace(/^(TUGRA_IP_BOXPG\|0\n)(.)/m, (_m, a: string, c: string) => `${a}${c === "A" ? "B" : "A"}`) : o;
      }, "00000000000000af"),
    ).toBeNull();
    expect(bash("ls /tmp/tugra-census-00000000000000a[def] 2>/dev/null || echo none").trim()).toBe("none");
    expect(parseCensusHead("TUGRA_IP_BOXS|FAIL")).toBeNull();
    expect(parseCensusHead(`TUGRA_IP_BOXS|10|${"0".repeat(64)}`)).toBeNull();
  });
});
