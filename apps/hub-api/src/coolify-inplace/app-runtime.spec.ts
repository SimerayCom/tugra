import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validRunCarry } from "../deploy/run-carry";
import { APPRUN_MARK, appRuntimeDiff, buildAppEnvValuesScript, buildAppRunReadScript, carryOf, commitOfImage, envEntryHash, envToLearn, parseAppEnvValues, parseAppRunRead, secretEnvDiffering, type AppRuntime } from "./app-runtime";

const SALT = "0123456789abcdef0123456789abcdef";
const ID = "a".repeat(64);
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
const IMG = `sha256:${"c".repeat(64)}`;
const cfg = { Image: "webuuid:aaa", Entrypoint: ["docker-entrypoint.sh"], Cmd: ["node", "server.js"], User: "", WorkingDir: "/app", Healthcheck: null };

/** What the host prints for one container: its env as NAME + salted hash, never the value. */
function lines(ref: string, o: { env: string[]; host?: Record<string, unknown>; aliases?: string[]; mounts?: string[]; health?: unknown; imageId?: string | null } = { env: [] }): string[] {
  const id = ref.length === 64 ? ref : "f".repeat(64);
  return [
    `${APPRUN_MARK}|${ref}|present`,
    ...(o.imageId === null ? [] : [`${APPRUN_MARK}|${ref}|iid|${o.imageId ?? IMG}`]),
    `${APPRUN_MARK}|${ref}|ctr|${b64({ ...cfg, ...(o.health ? { Healthcheck: o.health } : {}) })}`,
    `${APPRUN_MARK}|${ref}|host|${b64({ Id: id, Hostname: id.slice(0, 12), Host: { NetworkMode: "coolify", ...(o.host ?? {}) }, Networks: { coolify: { Aliases: [...(o.aliases ?? []), id.slice(0, 12)] } } })}`,
    `${APPRUN_MARK}|${ref}|img|${b64(cfg)}`,
    ...["PATH=/usr/bin", ...o.env].map((e) => `${APPRUN_MARK}|${ref}|env|${e.slice(0, e.indexOf("="))}|${envEntryHash(SALT, e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1))}`),
    `${APPRUN_MARK}|${ref}|ienv|PATH|${envEntryHash(SALT, "PATH", "/usr/bin")}`,
    ...(o.mounts ?? []).map((m) => `${APPRUN_MARK}|${ref}|mount|${m}`),
    `${APPRUN_MARK}|${ref}|end`,
  ];
}
const read = (out: string[], refs: string[]): Map<string, AppRuntime> => {
  const m = parseAppRunRead(out.join("\n"), refs)!;
  return new Map([...m].map(([k, v]) => [k, (v as { ok: true; rt: AppRuntime }).rt]));
};

describe("app runtime read (in-place takeover)", () => {
  it("the host script hashes every variable on the box with a salt and prints no value", () => {
    const s = buildAppRunReadScript([{ id: ID, name: "webuuid-1", image: "webuuid:aaa" }, { name: "tugra_app1" }], SALT);
    expect(s).toContain(`S='${SALT}'`);
    for (const l of s.split("\n").filter((x) => x.includes(".Config.Env"))) expect(l.trim()).toMatch(/\| envh "\$1" i?env$/);
    expect(s).not.toMatch(/docker\s+(rm|kill|stop|start|exec|update)\b/);
    expect(() => buildAppRunReadScript([{ name: "x;rm" }], SALT)).toThrow();
    expect(() => buildAppRunReadScript([{ name: "x" }], "short")).toThrow();
  });

  it("run on a shell with a stand-in docker, it prints the same hash the hub computes, and no value", () => {
    const dir = mkdtempSync(join(tmpdir(), "apprun-"));
    try {
      const docker = join(dir, "docker");
      // a stand-in that answers each inspect format the way docker does (Go-quoted env lines, JSON for the templates)
      writeFileSync(
        docker,
        [
          "#!/bin/sh",
          '[ "$1" = image ] && shift',
          'f="$3"',
          'case "$f" in',
          `  *'.Name}}|'*) echo '/webuuid-1|webuuid:aaa' ;;`,
          `  *'range .Config.Env'*) if [ "$4" = ${IMG} ]; then printf '%s\\n' '"PATH=/usr/bin"'; else printf '%s\\n' '"PATH=/usr/bin"' '"API_TOKEN=s3cr3t-value"' '"MULTI=a\\nb"'; fi ;;`,
          `  '{{.Image}}') echo ${IMG} ;;`,
          `  *'"Host":'*) echo '{"Id":"${ID}","Hostname":"${ID.slice(0, 12)}","Host":{"NetworkMode":"coolify"},"Networks":{"coolify":{"Aliases":["api-internal"]}}}' ;;`,
          `  *'"Entrypoint":'*) echo '${JSON.stringify(cfg)}' ;;`,
          "  *) ;;",
          "esac",
        ].join("\n"),
      );
      chmodSync(docker, 0o755);
      const out = execFileSync("sh", ["-c", buildAppRunReadScript([{ id: ID, name: "webuuid-1", image: "webuuid:aaa" }], SALT)], { env: { PATH: `${dir}:${process.env.PATH}` } }).toString();
      expect(out).not.toContain("s3cr3t-value");
      const r = parseAppRunRead(out, [ID])!.get(ID)!;
      expect(r.ok).toBe(true);
      const rt = (r as { ok: true; rt: AppRuntime }).rt;
      expect(rt.spec.env).toEqual([`API_TOKEN=h:${envEntryHash(SALT, "API_TOKEN", "s3cr3t-value")}`, `MULTI=h:${createHashOfMulti()}`]);
      expect(rt.aliases).toEqual(["api-internal"]);
      expect(rt.imageId).toBe(IMG); // the id of the image the container runs, as the host prints it
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("two containers that run the same compare equal; the health check is Tugra's own and never a difference", () => {
    const m = read([...lines(ID, { env: ["PORT=8080"], host: { Ulimits: [{ Name: "nofile", Soft: 65535, Hard: 65535 }] }, aliases: ["webuuid-1", "api-internal"], health: { Test: ["CMD-SHELL", "curl -f localhost"], Interval: 5e9 } }), ...lines("tugra_app1", { env: ["PORT=8080"], host: { Ulimits: [{ Name: "nofile", Soft: 65535, Hard: 65535 }] }, aliases: ["api-internal"] })], [ID, "tugra_app1"]);
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1" })).toEqual([]);
  });

  it("two containers that run the same tag on different images differ by the named flag image: the image is compared by id, never by the tag's text", () => {
    const other = `sha256:${"d".repeat(64)}`;
    const m = read([...lines(ID, { env: ["PORT=8080"] }), ...lines("tugra_app1", { env: ["PORT=8080"], imageId: other })], [ID, "tugra_app1"]);
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1" })).toEqual(["image"]);
    // the same image id compares equal whatever the tag says
    const same = read([...lines(ID, { env: [] }), ...lines("tugra_app1", { env: [] })], [ID, "tugra_app1"]);
    expect(appRuntimeDiff(same.get(ID)!, same.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1" })).toEqual([]);
  });

  it("a service member: Coolify's own variables (COOLIFY_*, SERVICE_FQDN_*, SERVICE_URL_*) that Tugra's container does not have are not a difference", () => {
    const coolifyEnv = ["PORT=8080", "COOLIFY_FQDN=x.example.com", "COOLIFY_CONTAINER_NAME=web-uuid", "SERVICE_FQDN_WEB=x.example.com", "SERVICE_URL_WEB=https://x.example.com", "SERVICE_PASSWORD_DB=s3cret"];
    const m = read([...lines(ID, { env: coolifyEnv }), ...lines("tugra_app1", { env: ["PORT=8080"] })], [ID, "tugra_app1"]);
    // the compose file's own variables still count: a generated password the file names, a variable whose value moved
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1", service: true })).toEqual(["env:SERVICE_PASSWORD_DB"]);
    // an app is compared as before: every variable counts
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1" })).toEqual(["env:COOLIFY_CONTAINER_NAME", "env:COOLIFY_FQDN", "env:SERVICE_FQDN_WEB", "env:SERVICE_PASSWORD_DB", "env:SERVICE_URL_WEB"]);
  });

  it("a service member: a Coolify variable Tugra's container also sets, to another value, is still a difference", () => {
    const m = read([...lines(ID, { env: ["SERVICE_URL_WEB=https://a"] }), ...lines("tugra_app1", { env: ["SERVICE_URL_WEB=https://b"] })], [ID, "tugra_app1"]);
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1", service: true })).toEqual(["env:SERVICE_URL_WEB"]);
  });

  it("a read that names no image id is not a read: it is never taken as the same image", () => {
    const r = parseAppRunRead(lines(ID, { env: [], imageId: null }).join("\n"), [ID])!.get(ID)!;
    expect(r).toEqual({ ok: false, reason: "invalid" });
  });

  it("names what differs: a variable's value, a ulimit, a tmpfs, a read-only mount, a missing name; never a value", () => {
    const m = read(
      [
        ...lines(ID, { env: ["PORT=8080", "API_URL=https://x"], host: { Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }], Tmpfs: { "/tmp": "" } }, aliases: ["api-internal"], mounts: ["bind||/srv/ca.pem|/etc/ca.pem|false"] }),
        ...lines("tugra_app1", { env: ["PORT=3000", "API_URL=https://x"] }),
      ],
      [ID, "tugra_app1"],
    );
    const d = appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1" });
    expect(d).toEqual(["alias:api-internal", "env:PORT", "mount:/etc/ca.pem", "tmpfs:/tmp", "ulimit:nofile"]);
    expect(d.join(",")).not.toMatch(/8080|3000/);
  });

  it("a Coolify volume Tugra aliased is the same data under Tugra's name", () => {
    const m = read([...lines(ID, { env: [], mounts: ["volume|uuid_cfg|/var/lib/docker/volumes/uuid_cfg/_data|/cfg|false"] }), ...lines("tugra_app1", { env: [], mounts: ["volume|tugra_app1_cfg|/var/lib/docker/volumes/tugra_app1_cfg/_data|/cfg|false"] })], [ID, "tugra_app1"]);
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [{ from: "uuid_cfg", to: "tugra_app1_cfg" }], coolifyName: "webuuid-1" })).toEqual([]);
    expect(appRuntimeDiff(m.get(ID)!, m.get("tugra_app1")!, { volumes: [], coolifyName: "webuuid-1" })).toEqual(["mount:/cfg"]);
  });

  it("the carry holds the HostConfig, undeclared read-only mounts and only the runtime variables the box confirmed by hash", () => {
    const m = read([...lines(ID, { env: ["COOLIFY_CONTAINER_NAME=webuuid-1", "SOURCE_COMMIT=abc1234", "API_KEY=zzz"], host: { MemorySwappiness: 60, CpuShares: 1024 }, mounts: ["bind||/srv/ca.pem|/etc/ca.pem|false", "bind||/srv/up|/uploads|true"] })], [ID]);
    const { carry } = carryOf(m.get(ID)!, { declaredPaths: ["/uploads"], coolifyName: "webuuid-1", commitSha: "abc1234", salt: SALT });
    expect(carry).toEqual({ v: 1, host: { memorySwappiness: 60, cpuShares: 1024 }, mounts: [{ type: "bind", source: "/srv/ca.pem", destination: "/etc/ca.pem" }], env: ["COOLIFY_CONTAINER_NAME=webuuid-1", "SOURCE_COMMIT=abc1234"] });
    // a commit the hub does not know is not guessed
    expect(carryOf(m.get(ID)!, { declaredPaths: [], coolifyName: "other", commitSha: null, salt: SALT }).carry?.env).toBeUndefined();
  });

  it("carries a git-built container's real commit (from its image tag) and the runtime variables Coolify left empty", () => {
    const sha = "3f9c2b1e8d7a6c5b4a3f2e1d0c9b8a7f6e5d4c3b";
    const env = [`SOURCE_COMMIT=${sha}`, "COOLIFY_URL=", "COOLIFY_FQDN=", "COOLIFY_BRANCH=", "COOLIFY_RESOURCE_UUID=webuuid", "COOLIFY_CONTAINER_NAME=webuuid-1"];
    const m = read([...lines(ID, { env })], [ID]);
    // the plan carried no commit: the image Coolify built (`<uuid>:<commit>`) holds it
    const { carry } = carryOf(m.get(ID)!, { declaredPaths: [], coolifyName: "webuuid-1", commitSha: null, image: `webuuid:${sha}`, uuid: "webuuid", hosts: [], branch: null, salt: SALT });
    expect(carry?.env).toEqual(["COOLIFY_CONTAINER_NAME=webuuid-1", `SOURCE_COMMIT=${sha}`, "COOLIFY_URL=", "COOLIFY_FQDN=", "COOLIFY_BRANCH=", "COOLIFY_RESOURCE_UUID=webuuid"]);
    // an address and branch Coolify set are confirmed by hash from what the record serves
    const m2 = read([...lines(ID, { env: ["COOLIFY_URL=https://a.example.com,https://b.example.com", "COOLIFY_FQDN=a.example.com,b.example.com", "COOLIFY_BRANCH=main"] })], [ID]);
    expect(carryOf(m2.get(ID)!, { declaredPaths: [], coolifyName: "x", commitSha: null, hosts: ["a.example.com", "b.example.com"], branch: "main", salt: SALT }).carry?.env).toEqual(["COOLIFY_URL=https://a.example.com,https://b.example.com", "COOLIFY_FQDN=a.example.com,b.example.com", "COOLIFY_BRANCH=main"]);
    expect(validRunCarry(carry)).toBe(true);
  });

  it("reads the commit from an image Coolify built, never from another image", () => {
    expect(commitOfImage("webuuid:3f9c2b1e8d7a", "webuuid")).toBe("3f9c2b1e8d7a");
    expect(commitOfImage("registry.example.com:5000/team/webuuid:3f9c2b1e8d7a", "webuuid")).toBe("3f9c2b1e8d7a");
    expect(commitOfImage("nginx:1.27", "webuuid")).toBeNull();
    expect(commitOfImage("other:3f9c2b1e8d7a", "webuuid")).toBeNull();
    expect(commitOfImage("registry.example.com:5000/webuuid", "webuuid")).toBeNull();
  });

  it("a container docker run cannot reproduce here (a fixed IP) has no carry, by name", () => {
    const out = lines(ID, { env: [] }).map((l) => (l.includes("|host|") ? `${APPRUN_MARK}|${ID}|host|${b64({ Id: ID, Hostname: ID.slice(0, 12), Host: {}, Networks: { coolify: { IPAMConfig: { IPv4Address: "10.0.1.5" } } } })}` : l));
    const m = read(out, [ID]);
    expect(carryOf(m.get(ID)!, { declaredPaths: [], coolifyName: "x", commitSha: null, salt: SALT })).toEqual({ carry: null, unsupported: ["ip"] });
  });

  it("a cut or incomplete answer is never a pass", () => {
    expect(parseAppRunRead("x …(truncated)", [ID])).toBeNull();
    const noEnd = lines(ID, { env: [] }).filter((l) => !l.endsWith("|end"));
    expect(parseAppRunRead(noEnd.join("\n"), [ID])!.get(ID)).toEqual({ ok: false, reason: "invalid" });
    const badKey = [...lines(ID, { env: [] }).slice(0, -1), `${APPRUN_MARK}|${ID}|env|?|${"0".repeat(64)}`, `${APPRUN_MARK}|${ID}|end`];
    expect(parseAppRunRead(badKey.join("\n"), [ID])!.get(ID)).toEqual({ ok: false, reason: "invalid" });
  });
});

/** The hash of `"MULTI=a\nb"` as docker's `%q` prints it (the backslash-n is two characters on the line). */
function createHashOfMulti(): string {
  // envEntryHash quotes plain values; this one carries Go's escape, so it is hashed as the line itself
  const { createHash } = jest.requireActual<typeof import("node:crypto")>("node:crypto");
  return createHash("sha256").update(`${SALT}"MULTI=a\\nb"`).digest("hex");
}

describe("Coolify's own runtime variables", () => {
  const id = "a".repeat(64);
  const target = { id, name: "webuuid-1", image: "webuuid:abc" };
  const bash = (script: string): string => execFileSync("bash", ["-c", script], { encoding: "utf8" });
  /** A fake docker: the identity line, then the env entries whose name the template keeps, JSON-quoted like `{{json .}}`. */
  const docker = (env: string[]): string => {
    const q = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
    return [
      "docker() {",
      '  case "$3" in',
      "    *Config.Env*)",
      ...env.map((e) => `      case "$3" in *${q(`"${e.slice(0, e.indexOf("="))}"`)}*) printf '%s\\n' ${q(JSON.stringify(e))} ;; esac`),
      "      ;;",
      `    *) echo ${q(`/${target.name}|${target.image}`)} ;;`,
      "  esac",
      "}",
    ].join("\n");
  };

  it("asks for the named variables only, validated, and a script carries no value", () => {
    const s = buildAppEnvValuesScript(target, ["COOLIFY_FQDN", "HOST"]);
    expect(s).toContain('{{if eq $k "COOLIFY_FQDN" "HOST"}}{{json .}}{{println}}{{end}}');
    expect(s).not.toMatch(/docker\s+(rm|exec|run|stop|kill)\b/);
    expect(() => buildAppEnvValuesScript(target, ['A"B'])).toThrow();
    expect(() => buildAppEnvValuesScript(target, [])).toThrow();
    expect(() => buildAppEnvValuesScript({ ...target, id: "x" }, ["A"])).toThrow();
  });

  it("reads the values back exactly, an equals sign and a quote inside a value included, and nothing else", () => {
    const out = bash(`${docker(["COOLIFY_FQDN=web.example.com,legacy.example.org", 'MSG=a "quoted" b=c', "SECRET=hunter2", "HOST=0.0.0.0"])}\n${buildAppEnvValuesScript(target, ["COOLIFY_FQDN", "MSG", "HOST"])}`);
    expect(out).not.toContain("hunter2");
    const v = parseAppEnvValues(out, id, ["COOLIFY_FQDN", "MSG", "HOST"]);
    expect(v).toEqual(new Map([["COOLIFY_FQDN", "web.example.com,legacy.example.org"], ["MSG", 'a "quoted" b=c'], ["HOST", "0.0.0.0"]]));
  });

  it("is null for a container that is gone, changed or cut, and for a value it was not asked for", () => {
    expect(parseAppEnvValues(`TUGRA_IP_APPENV|${id}|absent`, id, ["A"])).toBeNull();
    expect(parseAppEnvValues(`TUGRA_IP_APPENV|${id}|changed`, id, ["A"])).toBeNull();
    expect(parseAppEnvValues(`TUGRA_IP_APPENV|${id}|present\nTUGRA_IP_APPENV|${id}|v|${Buffer.from('"A=1"').toString("base64")}`, id, ["A"])).toBeNull();
    expect(parseAppEnvValues(`TUGRA_IP_APPENV|${id}|present\nTUGRA_IP_APPENV|${id}|v|${Buffer.from('"B=1"').toString("base64")}\nTUGRA_IP_APPENV|${id}|end`, id, ["A"])).toBeNull();
    expect(parseAppEnvValues(`TUGRA_IP_APPENV|${id}|present\nTUGRA_IP_APPENV|${id}|end\n…(truncated)`, id, ["A"])).toBeNull();
  });

  it("learns what the record lacks or has differently, leaves what the carry brings, and keeps a remapped host", () => {
    const salt = "0".repeat(32);
    const h = (k: string, v: string): string => `${k}=h:${envEntryHash(salt, k, v)}`;
    const coolify = { spec: { v: 1, image: "i", env: [h("PORT", "8080"), h("HOST", "0.0.0.0"), h("COOLIFY_FQDN", "x"), h("COOLIFY_CONTAINER_NAME", "n"), h("DATABASE_URL", "postgres://pguuid/db"), h("HOSTNAME", "abc")] }, aliases: [] } as unknown as Parameters<typeof envToLearn>[0];
    const r = envToLearn(coolify, { PORT: "8080", DATABASE_URL: "postgres://tugra_db_db1/db" }, { salt, carried: ["COOLIFY_CONTAINER_NAME"], own: { hosts: ["tugra_db_db1"], uuids: ["pguuid"] } });
    expect(r).toEqual({ fetch: ["HOST", "COOLIFY_FQDN"], verify: ["DATABASE_URL"], foreign: [] });
  });

  it("a carried Coolify variable the record holds with another value is learned (the record would win over the carry)", () => {
    const salt = "0".repeat(32);
    const h = (k: string, v: string): string => `${k}=h:${envEntryHash(salt, k, v)}`;
    const coolify = { spec: { v: 1, image: "i", env: [h("COOLIFY_BRANCH", ""), h("COOLIFY_RESOURCE_UUID", "u1"), h("COOLIFY_CONTAINER_NAME", "n")] }, aliases: [] } as unknown as Parameters<typeof envToLearn>[0];
    const carried = ["COOLIFY_BRANCH", "COOLIFY_RESOURCE_UUID", "COOLIFY_CONTAINER_NAME"];
    const r = envToLearn(coolify, { COOLIFY_BRANCH: "main", COOLIFY_RESOURCE_UUID: "u1" }, { salt, carried, own: { hosts: [], uuids: [] } });
    expect(r).toEqual({ fetch: ["COOLIFY_BRANCH"], verify: [], foreign: [] });
  });

  describe("a changed value is kept only when it names this takeover's own Tugra resource", () => {
    const salt = "0".repeat(32);
    const h = (k: string, v: string): string => `${k}=h:${envEntryHash(salt, k, v)}`;
    const OWN = { hosts: ["tugra_db_cmx080vl90scmmp019pecfhfe"], uuids: ["hap14yfrktu3szwm6r5rugd6"] };
    const coolify = (env: string[]) => ({ spec: { v: 1, image: "i", env }, aliases: [] }) as unknown as Parameters<typeof envToLearn>[0];

    it("another project's database host is foreign: never kept, never fetched", () => {
      const c = coolify([h("DATABASE_URL", "postgres://u:p@hap14yfrktu3szwm6r5rugd6:5432/db"), h("REDIS_URL", "redis://:p@ws26rmr5nqby960l8s7v0kd4:6379")]);
      const have = { DATABASE_URL: "postgres://u:p@k60kmns0inotexx30ssmknw0:5432/db", REDIS_URL: "redis://:p@z8a9f34x7rzukvkqdckbn4y3:6379" };
      expect(envToLearn(c, have, { salt, carried: [], own: OWN })).toEqual({ fetch: [], verify: [], foreign: ["DATABASE_URL", "REDIS_URL"] });
    });
    it("a value that names no resource of this takeover is carried from Coolify's container, even when Coolify's holds an old token the record's lacks", () => {
      const c = coolify([h("REDIS_URL", "redis://hap14yfrktu3szwm6r5rugd6:6379")]);
      expect(envToLearn(c, { REDIS_URL: "redis://section-redis.internal:6379" }, { salt, carried: [], own: OWN })).toEqual({ fetch: ["REDIS_URL"], verify: [], foreign: [] });
    });
    it("a value that names an own host and another project's host is foreign", () => {
      const c = coolify([h("URLS", "a")]);
      expect(envToLearn(c, { URLS: "mongodb://u:p@tugra_db_cmx080vl90scmmp019pecfhfe:27017,k60kmns0inotexx30ssmknw0:27017/d" }, { salt, carried: [], own: OWN }).foreign).toEqual(["URLS"]);
    });
    it("another Tugra resource's container name is foreign too; an own one is only a candidate, kept when Coolify's own value names the same resource", () => {
      const c = coolify([h("A", "x"), h("B", "x")]);
      const r = envToLearn(c, { A: "postgres://tugra_db_cmx999zzzzzzzzzzzzzzzzzzz:5432/d", B: "postgres://u@tugra_db_cmx080vl90scmmp019pecfhfe:5432/d" }, { salt, carried: [], own: OWN });
      expect(r).toEqual({ fetch: [], verify: ["B"], foreign: ["A"] });
    });
    it("a candidate is never silently dropped by the cap on one read: what does not fit is foreign", () => {
      const keys = Array.from({ length: 62 }, (_, n) => `K${n}`);
      const c = coolify(keys.map((k) => h(k, "x")));
      const have = Object.fromEntries(keys.map((k) => [k, "postgres://u@tugra_db_cmx080vl90scmmp019pecfhfe:5432/d"]));
      const r = envToLearn(c, have, { salt, carried: [], own: OWN });
      expect(r.verify).toHaveLength(60);
      expect(r.foreign).toEqual(["K60", "K61"]);
    });
    it("a host name is matched whole: a value that merely contains an own host name inside a longer name is not kept", () => {
      const c = coolify([h("A", "x")]);
      expect(envToLearn(c, { A: "postgres://u@xtugra_db_cmx080vl90scmmp019pecfhfe-other:5432/d" }, { salt, carried: [], own: OWN })).toEqual({ fetch: ["A"], verify: [], foreign: [] });
    });
  });

  it("lists the credential variables the record holds with another value, and no other: a name the record lacks and a plain setting are left alone", () => {
    const salt = "0".repeat(32);
    const h = (k: string, v: string): string => `${k}=h:${envEntryHash(salt, k, v)}`;
    const coolify = { spec: { v: 1, image: "i", env: [h("MEILI_MASTER_KEY", "k1"), h("SERVICE_PASSWORD_X", "same"), h("API_TOKEN", "t"), h("MEILI_ENV", "production"), h("DB_SECRET", "s"), h("BAD NAME", "x")] }, aliases: [] } as unknown as Parameters<typeof secretEnvDiffering>[0];
    const record = { MEILI_MASTER_KEY: "other", SERVICE_PASSWORD_X: "same", MEILI_ENV: "development" };
    expect(secretEnvDiffering(coolify, record, salt)).toEqual(["MEILI_MASTER_KEY"]);
    expect(secretEnvDiffering(coolify, { ...record, API_TOKEN: "t2", DB_SECRET: "s" }, salt)).toEqual(["MEILI_MASTER_KEY", "API_TOKEN"]);
  });
});
