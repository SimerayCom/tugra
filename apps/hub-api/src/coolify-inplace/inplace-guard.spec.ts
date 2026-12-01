import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aliasedVolumes,
  buildBoxCensusScript,
  buildDbClientsScript,
  buildGuardInstallScript,
  buildGuardReadScript,
  buildImagePinCheckScript,
  buildImagePinScript,
  buildImageUnpinScript,
  imagePinName,
  parseImagePins,
  buildPinCheckScript,
  buildPinScript,
  buildUnpinScript,
  dbProxyOf,
  guardLoop,
  hasBackgroundSignal,
  holdersOf,
  itemOfCtr,
  GUARD_MARK,
  parseBoxCensus,
  parseBoxCensusWhy,
  parseCensusHead,
  parseDbClients,
  parseGuardRead,
  parsePins,
  pinName,
  portHolders,
  readBoxCensus,
  readBoxCensusReport,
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
  it("a Coolify helper that has run for hours is left over from a deploy that never finished: not a deploy in progress", () => {
    const at = (iso: string) => parseBoxCensus(CENSUS.replace(`${ctr(H("2"), "deploy-x", { image: "ghcr.io/coollabsio/coolify-helper:1.0.8", ctype: "" })}`, `${ctr(H("2"), "deploy-x", { image: "ghcr.io/coollabsio/coolify-helper:1.0.8", ctype: "" })}\n${GUARD_MARK.started}|${H("2")}|${iso}`))!;
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(strandedCoolify(at("2026-07-15T17:42:59.28718783Z"), items, now)).not.toContainEqual({ name: "deploy-x", reason: "deploying" });
    expect(strandedCoolify(at("2026-12-01T11:50:00.000000000Z"), items, now)).toContainEqual({ name: "deploy-x", reason: "deploying" });
    // no start time reported: taken as a deploy, never guessed away
    expect(strandedCoolify(c, items, now)).toContainEqual({ name: "deploy-x", reason: "deploying" });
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
  const bash = (script: string): string => execFileSync("bash", ["-s"], { input: script, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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

describe("the census of a box that moves while it is read", () => {
  // the script goes in on stdin: a big fake docker passed as one `-c` argument exceeds Linux's 128 KiB per-argument limit (E2BIG)
  const bash = (script: string, env: NodeJS.ProcessEnv = process.env): string => execFileSync("bash", ["-s"], { input: script, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env });
  const id = (n: number): string => n.toString(16).padStart(64, "0");
  const line = (n: number): string => `printf 'TUGRA_IP_BOX|${id(n)}|/ctr-${n}|true|img:1|no|true|application||true|\\n'; printf 'TUGRA_IP_BOXN|${id(n)}|coolify|10.0.0.${n}|\\n'`;
  /** A fake docker: `ps` lists the ids of PS (one list per call number, the last repeats); `inspect` prints the lines of the ids it knows, and fails on ids in GONE (no such object) or BROKEN (an error). */
  const fake = (o: { ps: number[][]; gone?: number[]; broken?: number[]; dir: string }): string => {
    const lists = o.ps.map((l, i) => `    ${i + 1}) ${l.map((n) => `echo ${id(n)};`).join(" ")} ;;`).join("\n");
    const last = o.ps.length;
    const known = [...new Set(o.ps.flat())];
    const inspectCases = known.map((n) => `        ${id(n)}) ${(o.gone ?? []).includes(n) ? `echo "Error: No such object: ${id(n)}" >&2; bad=1` : (o.broken ?? []).includes(n) ? `echo "Error response from daemon: permission denied reading ${id(n)}" >&2; bad=1` : line(n)} ;;`).join("\n");
    return [
      `D=${JSON.stringify(o.dir)}`,
      "sleep() { :; }",
      "docker() {",
      '  case "$1" in',
      "    ps) n=$(cat $D/ps 2>/dev/null || echo 0); n=$((n+1)); echo $n > $D/ps; [ $n -gt " + last + " ] && n=" + last + ";",
      '        case $n in',
      lists,
      "        esac ;;",
      '    inspect) f="$3"; case "$f" in *"join "*) echo "template parsing error: template: :1:643: executing \\"\\" at <$s.Aliases>: wrong type for value; expected []string; got interface {}" >&2; return 1 ;; esac',
      "      shift 3; bad=0; for i in \"$@\"; do case $i in",
      inspectCases,
      "      esac; done; return $bad ;;",
      "    volume) case \"$2\" in ls) echo vol-a ;; inspect) echo 'TUGRA_IP_BOXV|vol-a|/var/lib/docker/volumes/vol-a/_data|' ;; esac ;;",
      "  esac",
      "}",
      "",
    ].join("\n");
  };
  const tmp = (): string => bash("mktemp -d").trim();

  it("reads aliases without `join` (a network whose Aliases is null or not a []string made the whole template fail on a real box)", async () => {
    const script = buildBoxCensusScript("0000000000000a01");
    expect(script).not.toMatch(/\{\{\s*join/);
    expect(script).toContain("{{range $i, $a := $s.Aliases}}{{if $i}},{{end}}{{$a}}{{end}}");
    const d = tmp();
    // the fake docker answers a `join` template like the real one did, and a null alias list with an empty field
    const census = await readBoxCensus(async (s) => bash(`${fake({ ps: [[1, 2]], dir: d })}\n${s}`), "0000000000000a01");
    expect(census?.ctrs.map((c) => c.name)).toEqual(["ctr-1", "ctr-2"]);
    expect(census?.ctrs[0].nets).toEqual([{ net: "coolify", ip: "10.0.0.1", aliases: [] }]);
    // and the old template really does fail with it
    const old = bash(`${fake({ ps: [[1]], dir: d })}\ndocker inspect -f '{{join $s.Aliases ","}}' x 2>&1; true`);
    expect(old).toContain("wrong type for value; expected []string");
  });

  it("a container that vanishes between ps and inspect is skipped (the rest of the box is read)", async () => {
    const d = tmp();
    const docker = fake({ ps: [[1, 2, 3], [1, 3]], gone: [2], dir: d });
    const r = await readBoxCensusReport(async (s) => bash(`${docker}\n${s}`), "0000000000000a02");
    expect(r.why).toBe("");
    expect(r.census?.ctrs.map((c) => c.name)).toEqual(["ctr-1", "ctr-3"]);
    expect(bash(`ls /tmp/tugra-census-0000000000000a02* 2>/dev/null || echo none`).trim()).toBe("none");
  });

  it("a container that is still listed and cannot be inspected is a named failure, after three tries", async () => {
    const d = tmp();
    const docker = fake({ ps: [[1, 2, 3]], broken: [2], dir: d });
    const r = await readBoxCensusReport(async (s) => bash(`${docker}\n${s}`), "0000000000000a03");
    expect(r.census).toBeNull();
    expect(r.why).toMatch(/^inspect: Error response from daemon: permission denied reading \.\.\./);
    expect(bash(`cat ${d}/ps`).trim()).toBe("6"); // per attempt: the listing, then the re-listing of the failing container
    expect(r.why).not.toContain("|");
  });

  it("a snapshot that fails once is tried again", async () => {
    const d = tmp();
    // the first listing of the box fails (a daemon hiccup), the next works
    const docker = `${fake({ ps: [[1, 2]], dir: d })}\n_o=$(declare -f docker); eval "_o$_o"\ndocker() { if [ "$1" = ps ] && [ ! -f ${d}/hiccup ]; then touch ${d}/hiccup; echo "Error response from daemon: hiccup" >&2; return 1; fi; _odocker "$@"; }`;
    const r = await readBoxCensusReport(async (s) => bash(`${docker}\n${s}`), "0000000000000a04");
    expect(r.why).toBe("");
    expect(r.census?.ctrs).toHaveLength(2);
  });

  it("names the part when ps, the volume list or the volume inspect fails", async () => {
    const d = tmp();
    const base = fake({ ps: [[1]], dir: d });
    const ps = await readBoxCensusReport(async (s) => bash(`${base}\n_o=$(declare -f docker); eval "_o$_o"\ndocker() { [ "$1" = ps ] && { echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; return 1; }; _odocker "$@"; }\n${s}`), "0000000000000a05");
    expect(ps.why).toBe("ps: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
    const vl = await readBoxCensusReport(async (s) => bash(`${base}\n_o=$(declare -f docker); eval "_o$_o"\ndocker() { [ "$1" = volume ] && [ "$2" = ls ] && { echo "volume list failed" >&2; return 1; }; _odocker "$@"; }\n${s}`), "0000000000000a06");
    expect(vl.why).toBe("volume-ls: volume list failed");
    const vi = await readBoxCensusReport(async (s) => bash(`${base}\n_o=$(declare -f docker); eval "_o$_o"\ndocker() { [ "$1" = volume ] && [ "$2" = inspect ] && { echo "boom user:secretpassword@host" >&2; return 1; }; _odocker "$@"; }\n${s}`), "0000000000000a07");
    expect(vi.why).toBe("volume-inspect: boom user:secretpassword@host");
  });

  it("masks a url login and long token-like runs in a docker error", async () => {
    const d = tmp();
    const base = fake({ ps: [[1]], dir: d });
    const r = await readBoxCensusReport(async (s) => bash(`${base}\n_o=$(declare -f docker); eval "_o$_o"\ndocker() { [ "$1" = ps ] && { echo "pull https://user:hunter2@registry.example.com failed token=abcdefghijklmnopqrstuvwxyz0123456789" >&2; return 1; }; _odocker "$@"; }\n${s}`), "0000000000000a08");
    expect(r.why).toBe("ps: pull https://...@registry.example.com failed ...");
    expect(r.why).not.toContain("hunter2");
  });

  it("with no sha256 tool on the server the failure is named (checksum), never a silent null", async () => {
    const d = tmp();
    const bin = tmp();
    for (const t of ["bash", "tr", "wc", "head", "tail", "sed", "cat", "rm", "find", "base64", "touch", "cut"]) bash(`p=$(command -v ${t}) && ln -s "$p" ${bin}/${t}`);
    const r = await readBoxCensusReport(async (s) => bash(`${fake({ ps: [[1]], dir: d })}\n${s}`, { ...process.env, PATH: bin }), "0000000000000a09");
    expect(r.census).toBeNull();
    expect(r.why).toMatch(/^checksum: /);
  });

  it("a big census stays well under the agent's 64 KiB cap in bytes, page by page, with the box moving in between", async () => {
    const d = tmp();
    const all = Array.from({ length: 300 }, (_, i) => i + 1);
    const docker = fake({ ps: [all, all.filter((n) => n !== 17)], gone: [17], dir: d });
    const sizes: number[] = [];
    const r = await readBoxCensusReport(async (s) => {
      const out = bash(`${docker}\n${s}`);
      sizes.push(Buffer.byteLength(out, "utf8"));
      return out;
    }, "0000000000000a0a");
    expect(r.why).toBe("");
    expect(r.census?.ctrs).toHaveLength(299);
    expect(sizes.length).toBeGreaterThan(2);
    expect(Math.max(...sizes)).toBeLessThan(60 * 1024);
  });

  it("a census output that is cut, empty or has no marker says so", async () => {
    expect((await readBoxCensusReport(async () => `x${"y".repeat(10)}\n…(truncated)`)).why).toMatch(/^head: the output was cut/);
    expect((await readBoxCensusReport(async () => null, "0000000000000a0b", () => "the agent is offline")).why).toBe("head: the agent is offline");
    expect((await readBoxCensusReport(async () => "docker: command not found")).why).toBe("head: unexpected output (docker: command not found)");
    expect((await readBoxCensusReport(async () => "TUGRA_IP_BOXF|size|wc did not give a size")).why).toBe("size: wc did not give a size");
  });

  it("a container line that cannot be read names the container", () => {
    const bad = parseBoxCensusWhy(`TUGRA_IP_BOX|${H("a")}|/x|true\nTUGRA_IP_BOX_END`);
    expect(bad.census).toBeNull();
    expect(bad.why).toMatch(/4 fields instead of 11/);
  });
});

describe("census template on a real daemon", () => {
  it("reads optional mount and network fields with index (a bind mount has no Name: docker fails the whole template on .Name)", () => {
    const s = buildBoxCensusScript("abcdef0123456789");
    expect(s).toContain('{{index . "Name"}}');
    expect(s).toContain('{{index $s "IPAddress"}}');
    expect(s).not.toMatch(/range \.Mounts\}\}[^\n]*\{\{\.Name\}\}/);
    expect(s).not.toContain("join $s.Aliases");
  });
});


describe("the image pins", () => {
  const ID = `sha256:${"a".repeat(64)}`;
  const ID2 = `sha256:${"b".repeat(64)}`;

  it("keep the exact local image in use: a created, never started container of that image, no network, nothing pulled, removed only by its own label", () => {
    const p = buildImagePinScript([ID]);
    expect(p).toContain("docker create");
    expect(p).toContain("--pull never");
    expect(p).toContain("--network none");
    expect(p).toContain("--label tugra.role=image-pin");
    expect(p).toContain('--label "tugra.pin.image=$1"');
    expect(p).not.toMatch(/docker\s+(start|run|rm|rmi|pull)\b/);
    expect(p).toContain(`pin '${ID}' '${imagePinName(ID)}'`);
    expect(buildImageUnpinScript([ID])).toContain('[ "$have" = "image-pin|$1" ]');
    expect(buildImagePinCheckScript([ID])).not.toMatch(/docker\s+(create|rm)\b/);
    expect(imagePinName(ID)).toMatch(/^tugra-pin-img-[0-9a-f]{20}$/);
    expect(imagePinName(ID)).not.toBe(imagePinName(ID2));
  });
  it("accept an image id only", () => {
    for (const bad of ["nginx:latest", "sha256:abc", `sha256:${"A".repeat(64)}`, "x; rm -rf /", `${ID}'`]) expect(() => buildImagePinScript([bad])).toThrow("invalid image id");
    expect(() => buildImagePinCheckScript(["nginx"])).toThrow();
    expect(() => buildImageUnpinScript(["nginx"])).toThrow();
  });
  it("parse what the host says, and nothing else", () => {
    expect(parseImagePins(`TUGRA_IP_IPIN|${ID}|ok\nTUGRA_IP_IPIN|${ID2}|absent`, [ID, ID2])?.get(ID2)).toBe("absent");
    expect(parseImagePins(`TUGRA_IP_IPIN|${ID}|ok`, [ID, ID2])).toBeNull();
    expect(parseImagePins("", [ID])).toBeNull();
    expect(parseImagePins(`TUGRA_IP_IPIN|${ID}|ok\n…(truncated)`, [ID])).toBeNull();
    expect(parseImagePins(`TUGRA_IP_IPIN|${ID}|weird`, [ID])).toBeNull();
  });

  // the scripts, executed against a fake docker that keeps images and containers in a temp folder (and knows what `image prune -a` would remove)
  const bashOk = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
  (bashOk ? describe : describe.skip)("on a box (real bash + fake docker)", () => {
    let dir: string;
    const FAKE = `#!/bin/bash
echo "$*" >> "$BOX/log"
c="$BOX/ctr"; mkdir -p "$c"
case "$1" in
  image)
    case "$2" in
      inspect) grep -qxF "$3" "$BOX/images" 2>/dev/null; exit $?;;
      prune) [ "$3" = "-a" ] || exit 0; while read -r i; do used=0; for f in "$c"/*; do [ -f "$f" ] && [ "$(sed -n 1p "$f")" = "$i" ] && used=1; done; [ "$used" = 1 ] || sed -i.bak "/^$i$/d" "$BOX/images"; done < "$BOX/images"; exit 0;;
    esac;;
  inspect)
    f="$c/$4"; [ -f "$f" ] || exit 1
    case "$3" in
      *tugra.pin.image*Image*) printf '%s|%s\n' "$(sed -n 3p "$f")" "$(sed -n 1p "$f")";;
      *tugra.role*tugra.pin.image*) printf '%s|%s\n' "$(sed -n 2p "$f")" "$(sed -n 3p "$f")";;
      *tugra.pin.image*) sed -n 3p "$f";;
    esac; exit 0;;
  create)
    [ -n "$FAIL_CREATE" ] && exit 1
    name=""; role=""; lbl=""; prev=""
    for a in "$@"; do
      [ "$prev" = "--name" ] && name="$a"
      [ "$prev" = "--label" ] && { case "$a" in tugra.role=*) role="\${a#tugra.role=}";; tugra.pin.image=*) lbl="\${a#tugra.pin.image=}";; esac; }
      prev="$a"
    done
    [ -f "$c/$name" ] && exit 1
    printf '%s\n%s\n%s\n' "\${@: -1}" "$role" "$lbl" > "$c/$name"; exit 0;;
  rm) [ -f "$c/$2" ] && { rm -f "$c/$2"; exit 0; }; exit 1;;
esac
exit 0
`;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tugra-imgpin-"));
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "docker"), FAKE);
      chmodSync(join(dir, "bin", "docker"), 0o755);
      writeFileSync(join(dir, "images"), `${ID}\n${ID2}\n`);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const bash = (script: string, env: Record<string, string> = {}): string =>
      spawnSync("bash", ["-s"], { input: script, env: { PATH: `${dir}/bin:${process.env.PATH}`, BOX: dir, ...env }, encoding: "utf8" }).stdout;
    const images = (): string[] => readFileSync(join(dir, "images"), "utf8").split("\n").filter(Boolean);
    const pins = (): string[] => (existsSync(join(dir, "ctr")) ? readdirSync(join(dir, "ctr")) : []);

    it("pins, checks, is idempotent, and gives the pin back", () => {
      expect(bash(buildImagePinScript([ID])).trim()).toBe(`TUGRA_IP_IPIN|${ID}|ok`);
      expect(pins()).toEqual([imagePinName(ID)]);
      expect(bash(buildImagePinScript([ID])).trim()).toBe(`TUGRA_IP_IPIN|${ID}|ok`); // already there: left as it is
      expect(readFileSync(join(dir, "log"), "utf8").match(/^create /gm)).toHaveLength(1);
      expect(bash(buildImagePinCheckScript([ID, ID2])).trim().split("\n")).toEqual([`TUGRA_IP_IPIN|${ID}|ok`, `TUGRA_IP_IPIN|${ID2}|missing`]);
      expect(bash(buildImageUnpinScript([ID])).trim()).toBe(`TUGRA_IP_IPIN|${ID}|ok`);
      expect(pins()).toEqual([]);
      expect(bash(buildImageUnpinScript([ID])).trim()).toBe(`TUGRA_IP_IPIN|${ID}|ok`); // nothing left to remove is fine
    });
    it("a docker image prune -a (what Coolify's cleanup runs) cannot remove a pinned image; an unpinned one goes", () => {
      bash(buildImagePinScript([ID]));
      bash("docker image prune -a -f");
      expect(images()).toEqual([ID]);
      bash(buildImageUnpinScript([ID]));
      bash("docker image prune -a -f");
      expect(images()).toEqual([]);
    });
    it("an image that is not on the box is `absent` (nothing to keep), and a create that fails is `failed`", () => {
      expect(bash(buildImagePinScript([`sha256:${"c".repeat(64)}`])).trim()).toBe(`TUGRA_IP_IPIN|sha256:${"c".repeat(64)}|absent`);
      expect(bash(buildImagePinScript([ID]), { FAIL_CREATE: "1" }).trim()).toBe(`TUGRA_IP_IPIN|${ID}|failed`);
      expect(pins()).toEqual([]);
    });
    it("never removes a container that is not its own pin of that image", () => {
      mkdirSync(join(dir, "ctr"), { recursive: true });
      writeFileSync(join(dir, "ctr", imagePinName(ID)), `${ID}\nvolume-pin\n${ID}\n`); // same name, another role
      expect(bash(buildImageUnpinScript([ID])).trim()).toBe(`TUGRA_IP_IPIN|${ID}|failed`);
      expect(pins()).toEqual([imagePinName(ID)]);
    });
  });
});
