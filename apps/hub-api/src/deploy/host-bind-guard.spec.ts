import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_BIND_CHECK, hostBindGuardSteps, hostBindsOf, nestedHostBind } from "./host-bind-guard";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { buildRecreateDeployScript, buildRollingDeployScript, buildRunScript, type AppSpec } from "./deploy-script";

const app = (over: Partial<AppSpec> = {}): AppSpec => ({ id: "app1", name: "web", source: "IMAGE", image: "nginx:1", ...over }) as unknown as AppSpec;

describe("hostBindsOf", () => {
  it("reads the host folders and the binds of the Docker options, normalized, writable unless read-only", () => {
    expect(
      hostBindsOf({
        hostMounts: [{ hostPath: "/mnt//media/", containerPath: "/m", readOnly: true }, { hostPath: "/mnt/up", containerPath: "/u", readOnly: false }, { hostPath: "/mnt/x", containerPath: "/x" }],
        dockerOptions: `-v /mnt/a:/a -v /mnt/b:/b:ro,z -v vol:/v -v /anon --mount type=bind,src=/mnt/c,dst=/c --mount 'type=bind,"source=/mnt/d,e",dst=/d,readonly' --mount type=bind,src=/mnt/f,dst=/f,ro=false -v /etc/localtime:/etc/localtime:ro`,
      }),
    ).toEqual([
      { path: "/mnt/media", writable: false },
      { path: "/mnt/up", writable: true },
      { path: "/mnt/x", writable: true },
      { path: "/mnt/a", writable: true },
      { path: "/mnt/b", writable: false },
      { path: "/mnt/c", writable: true },
      { path: "/mnt/d,e", writable: false },
      { path: "/mnt/f", writable: true },
    ]);
    for (const o of ["readonly,readonly=false", "ro=true,ro=0", "readonly=false,readonly"]) expect(hostBindsOf({ dockerOptions: `--mount type=bind,src=/mnt/x,dst=/x,${o}` })).toEqual([{ path: "/mnt/x", writable: true }]);
    // read-only at the top only: a disk mounted below the folder stays writable
    for (const v of ["writable", "WRITABLE", "disabled", "x"]) expect(hostBindsOf({ dockerOptions: `--mount type=bind,src=/mnt/x,dst=/x,readonly,bind-recursive=${v}` })).toEqual([{ path: "/mnt/x", writable: true }]);
    for (const v of ["enabled", "readonly"]) expect(hostBindsOf({ dockerOptions: `--mount type=bind,src=/mnt/x,dst=/x,readonly,bind-recursive=${v}` })).toEqual([{ path: "/mnt/x", writable: false }]);
    expect(hostBindsOf({ source: "COMPOSE", hostMounts: [{ hostPath: "/mnt/a" }] })).toEqual([]);
  });
});

describe("a path Docker would read differently from the check", () => {
  it.each(["/mnt/m/l ", " /mnt/m/l", "/mnt/m/l\t", "/mnt/m/l\n", "/mnt/m\n/l", "/mnt/m/l\u00a0", "/mnt/l/../x", "/mnt/x/.."])("%j is refused, as a host folder and in the Docker options", (p) => {
    expect(() => hostBindsOf({ hostMounts: [{ hostPath: p, readOnly: true }] })).toThrow(/host folder path/);
    const quoted = `'${p}:/h'`;
    expect(() => hostBindsOf({ dockerOptions: `-v ${quoted}` })).toThrow();
    expect(() => assertSafeDockerOptions(`-v ${quoted}`)).toThrow();
    expect(() => assertSafeDockerOptions(`--mount 'type=bind,"src=${p}",dst=/h'`)).toThrow();
  });
  it("a space or two dots inside a name are fine", () => {
    expect(hostBindsOf({ dockerOptions: "-v '/mnt/my films/a..b:/h'" })).toEqual([{ path: "/mnt/my films/a..b", writable: true }]);
    expect(() => assertSafeDockerOptions("-v '/mnt/my films/a..b:/h'")).not.toThrow();
  });
});

describe("nestedHostBind", () => {
  const w = (path: string) => ({ path, writable: true });
  const ro = (path: string) => ({ path, writable: false });
  it("a folder inside a writable one is refused, whichever of the two is the app's", () => {
    expect(nestedHostBind([ro("/mnt/a/b")], [w("/mnt/a")])).toMatchObject({ ownIs: "inner" });
    expect(nestedHostBind([w("/mnt/a")], [ro("/mnt/a/b")])).toMatchObject({ ownIs: "outer" });
    expect(nestedHostBind([w("/mnt/a"), ro("/mnt/a/b/c")], [])).not.toBeNull();
  });
  it("the whole server in another app is a decision of the owner and says nothing about this one", () => {
    expect(nestedHostBind([ro("/mnt/a")], [w("/")])).toBeNull();
  });
  it("the same folder twice, siblings, a read-only outer folder and a name that only starts the same are fine", () => {
    expect(nestedHostBind([w("/mnt/a")], [w("/mnt/a"), w("/mnt/ab"), w("/mnt/b")])).toBeNull();
    expect(nestedHostBind([w("/mnt/a/b")], [ro("/mnt/a")])).toBeNull();
  });
});

describe("the check on the server (the real script, on a stand-in for the server's file system)", () => {
  let H: string;
  beforeEach(() => {
    H = realpathSync(mkdtempSync(join(tmpdir(), "tugra-hb-")));
    for (const d of ["mnt/media/films", "mnt/t/real", "etc/cron.d", "var/lib/docker/volumes", "srv/x", "data/coolify/ssh/keys", "data/coolify/apps/a", "data/docker/volumes", "disk/media"]) mkdirSync(join(H, d), { recursive: true });
    writeFileSync(join(H, "mnt/file"), "x");
  });
  afterEach(() => rmSync(H, { recursive: true, force: true }));
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const run = (own: string[], seen: string[] = [], root = "/var/lib/docker", mounts = "") => {
    writeFileSync(join(H, "mountinfo"), mounts);
    const r = spawnSync("bash", ["-c", HOST_BIND_CHECK], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, H, TUGRA_HB_MI: join(H, "mountinfo"), TUGRA_HB_ROOT: root, TUGRA_HB_SEEN: b64(seen.map((s) => `${s}\n`).join("")), TUGRA_HB_OWN: b64(own.map((s) => `${s}\n`).join("")) },
    });
    return { ok: r.status === 0, out: r.stdout, err: r.stderr };
  };
  const link = (at: string, to: string) => symlinkSync(to, join(H, at));

  it("an ordinary folder, a file, one that does not exist yet and a link to an ordinary folder pass", () => {
    link("mnt/ln", "/disk/media");
    link("mnt/rel", "../disk/media");
    expect(run(["w/mnt/media", "r/mnt/file", "w/mnt/new/deep", "w/mnt/ln", "r/mnt/rel", "w/mnt/with space"])).toEqual({ ok: true, out: "", err: "" });
  });

  it.each([
    ["the server's root", "/", /whole server/],
    ["a relative way to the root", "../../../../..", /whole server/],
    ["a system folder", "/etc", /protected system folder/],
    ["a folder under one", "../../etc/cron.d", /protected system folder/],
    ["the Docker socket's folder", "/var/run", /protected system folder/],
  ])("a link to %s is refused, on the path itself and on a part of it", (_n, to, why) => {
    link("mnt/t/l", to);
    const r = run(["r/mnt/t/l"]);
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(why);
    link("mnt/t/l2", "/mnt/t");
    expect(run(["r/mnt/t/l2/l"]).ok).toBe(false);
    expect(run(["w/mnt/media", "r/mnt/t/l"]).ok).toBe(false);
  });

  it("a chain of links is followed to its end, a loop is refused", () => {
    link("mnt/t/a", "b");
    link("mnt/t/b", "/mnt/t/c");
    link("mnt/t/c", "../../etc");
    expect(run(["r/mnt/t/a"]).out).toMatch(/protected system folder/);
    link("mnt/t/x", "y");
    link("mnt/t/y", "x");
    expect(run(["r/mnt/t/x"]).out).toMatch(/could not be followed/);
  });

  it("a link whose target ends in a line break is read whole", () => {
    symlinkSync("/etc", join(H, "mnt/t/n\n"));
    link("mnt/t/k", "n\n");
    expect(run(["r/mnt/t/k"]).ok).toBe(false);
  });

  it("Docker's own data folder and the keys of a Coolify are out of reach, from inside and from above", () => {
    expect(run(["r/data/docker/volumes"], [], "/data/docker").out).toMatch(/data of Docker or of Coolify/);
    expect(run(["r/data"], [], "/data/docker").ok).toBe(false);
    expect(run(["r/data/coolify/ssh/keys"]).ok).toBe(false);
    expect(run(["r/data/coolify"]).ok).toBe(false);
    expect(run(["w/data/coolify/apps/a"]).ok).toBe(true);
    link("mnt/t/d", "/data/docker");
    expect(run(["r/disk/media"], [], "/mnt/t/d").ok).toBe(true);
    expect(run(["r/data/docker"], [], "/mnt/t/d").ok).toBe(false);
  });

  it("a server whose /mnt is a link to /var/mnt keeps its folders; the rest of /var stays closed", () => {
    rmSync(join(H, "mnt"), { recursive: true });
    mkdirSync(join(H, "var/mnt/a"), { recursive: true });
    mkdirSync(join(H, "var/opt/x"), { recursive: true });
    link("mnt", "var/mnt");
    expect(run(["w/mnt/a"]).ok).toBe(true);
    link("mnt/o", "/var/opt/x");
    link("mnt/v", "/var");
    link("opt", "var/opt");
    link("mnt/toopt", "/opt");
    expect(run(["w/mnt/toopt/x"]).ok).toBe(false);
    expect(run(["r/mnt/o"]).ok).toBe(false);
    expect(run(["r/mnt/v"]).ok).toBe(false);
  });

  describe("a disk mounted below a read-only folder", () => {
    // as the helper sees it: the server's root is bound read-only at $H, and what is mounted below shows whether that reached it
    const disk = (at: string, opts: string) => `40 30 8:1 / ${H}${at} ${opts},relatime shared:5 - ext4 /dev/sdb1 rw\n`;
    const root = () => `30 20 8:0 / ${H} ro,relatime - ext4 /dev/sda1 rw\n`;
    it("counts as writable when this server leaves it so, whichever of the two folders is the app's", () => {
      expect(run(["r/mnt/media/films"], ["r/mnt"], undefined, root() + disk("/mnt/media", "rw")).out).toMatch(/sits inside, or around/);
      expect(run(["r/mnt"], ["w/mnt/media/films"], undefined, root() + disk("/mnt/media", "rw")).ok).toBe(false);
      expect(run(["r/mnt", "r/mnt/media/films"], [], undefined, root() + disk("/mnt/media", "rw,nosuid")).ok).toBe(false);
      expect(run(["r/mnt/media/films"], ["r/mnt"], undefined, disk("/mnt/media/films", "rw")).ok).toBe(false);
    });
    it("a space and a backslash in its path are read", () => {
      mkdirSync(join(H, "mnt/my disk/x"), { recursive: true });
      expect(run(["r/mnt/my disk/x"], ["r/mnt"], undefined, disk("/mnt/my\\040disk", "rw")).ok).toBe(false);
      mkdirSync(join(H, "mnt/b\\040c/x"), { recursive: true });
      expect(run(["r/mnt/b\\040c/x"], ["r/mnt"], undefined, disk("/mnt/b\\134040c", "rw")).ok).toBe(false);
    });
    it("is fine when it is read-only too, sits elsewhere, or is the outer folder itself", () => {
      expect(run(["r/mnt/media/films"], ["r/mnt"], undefined, root() + disk("/mnt/media", "ro")).ok).toBe(true);
      expect(run(["r/mnt/media/films"], ["r/mnt"], undefined, disk("/mnt/t", "rw") + disk("/mnt/media/films/x", "rw") + disk("/mnt/med", "rw")).ok).toBe(true);
      expect(run(["r/mnt/media/films"], ["r/mnt/media"], undefined, disk("/mnt/media", "rw") + disk("/mnt", "rw")).ok).toBe(true);
    });
    it("an unreadable mount list stops a nested pair, not an ordinary folder", () => {
      const go = (own: string, seen: string) =>
        spawnSync("bash", ["-c", HOST_BIND_CHECK], { encoding: "utf8", env: { PATH: process.env.PATH, H, TUGRA_HB_MI: join(H, "none"), TUGRA_HB_ROOT: "", TUGRA_HB_SEEN: b64(`${seen}\n`), TUGRA_HB_OWN: b64(`${own}\n`) } }).status;
      expect(go("r/mnt/media/films", "r/mnt")).toBe(1);
      expect(go("r/mnt/media", "r/mnt/t")).toBe(0);
    });
  });

  it("the whole server bound by another container does not stop every other app", () => {
    expect(run(["r/mnt/media"], ["w/"]).ok).toBe(true);
  });

  it("a folder inside, or around, one a container uses is refused when the outer one is writable; links are seen through on both sides", () => {
    expect(run(["r/mnt/media/films"], ["w/mnt/media"]).out).toMatch(/sits inside, or around/);
    expect(run(["w/mnt/media"], ["r/mnt/media/films"]).ok).toBe(false);
    expect(run(["w/mnt/media/films"], ["r/mnt/media"]).ok).toBe(true);
    expect(run(["w/mnt/media"], ["w/mnt/media", "w/mnt/t"]).ok).toBe(true);
    link("mnt/t/m", "/mnt/media");
    expect(run(["r/mnt/media/films"], ["w/mnt/t/m"]).ok).toBe(false);
    expect(run(["w/mnt/t/m", "r/mnt/media/films"]).ok).toBe(false);
  });
});

describe("hostBindGuardSteps in the deploy scripts", () => {
  const bound = app({ hostMounts: [{ hostPath: "/mnt/a", containerPath: "/a", readOnly: true }], preDeployCommand: "migrate" } as Partial<AppSpec>);
  it("an app without host folders, or one the owner allowed, gets no step", () => {
    expect(hostBindGuardSteps(app())).toEqual([]);
    expect(hostBindGuardSteps({ ...bound, allowPrivilegedDockerOptions: true })).toEqual([]);
    expect(buildRunScript(app(), "v1")).not.toContain("TUGRA_HB_");
  });
  it("runs before any container of the app is started or removed, in every script, a rollback included", () => {
    const probe = { kind: "none" } as never;
    const scripts = [
      buildRunScript(bound, "v1"),
      buildRunScript(bound, "v1", false),
      buildRollingDeployScript(bound, "v1", { probe } as never),
      buildRecreateDeployScript(bound, "v1", { probe } as never),
    ];
    for (const s of scripts) {
      const at = s.indexOf("TUGRA_HB_OWN='");
      expect(at).toBeGreaterThan(0);
      for (const later of [s.search(/docker rm -f '?tugra_app1/), s.indexOf("docker run -d"), s.indexOf("/mnt/a:/a")]) if (later !== -1) expect(at).toBeLessThan(later);
      execFileSync("bash", ["-n", "-c", s]);
    }
  });
  describe("with a stand-in for docker", () => {
    let dir: string;
    beforeEach(() => (dir = realpathSync(mkdtempSync(join(tmpdir(), "tugra-hbd-")))));
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const go = (over: { ps?: string; inspect?: string; info?: string } = {}) => {
      const ps = over.ps ?? "printf '%s\\n' 1/exited/tugra_app1 2/created/tugra_app1-rollout 3/running/tugra_app1-x 4/exited/tugra_app12 5/exited/tugra_other";
      const run = `for a in "$@"; do case "$a" in TUGRA_HB_SEEN=*) printf %s "\${a#*=}" | base64 -d >"${dir}/seen";; esac; done`;
      writeFileSync(
        join(dir, "docker"),
        ["#!/bin/bash", 'case "$1" in', `ps) ${ps};;`, `inspect) ${over.inspect ?? 'echo "w/of/$4"'};;`, `info) ${over.info ?? "echo /var/lib/docker"};;`, `run) ${run};;`, "esac", ""].join("\n"),
        { mode: 0o755 },
      );
      return spawnSync("bash", ["-c", ["set -e", ...hostBindGuardSteps(bound), "echo STARTED"].join("\n")], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, TUGRA_AGENT_IMAGE: "img" } });
    };
    it("asks what every other app container binds and skips only a stopped container of the app itself", () => {
      const r = go();
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe("STARTED\n");
      expect(readFileSync(join(dir, "seen"), "utf8").trim().split("\n")).toEqual(["w/of/3", "w/of/4", "w/of/5"]);
    });
    it.each([
      ["the container list", { ps: "exit 1" }],
      ["a container that is still there", { inspect: "exit 1" }],
      ["Docker's data folder", { info: "exit 1" }],
      ["Docker's data folder (empty)", { info: "true" }],
    ])("stops when Docker does not answer for %s", (_n, over) => {
      const r = go(over);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/TUGRA: .*host folders/);
      expect(r.stdout).not.toContain("STARTED");
    });
    it("a container that went away in between is skipped", () => {
      const r = go({ ps: `case "$*" in *id=*) true;; *) echo 7/running/tugra_other;; esac`, inspect: "exit 1" });
      expect(r.stdout).toBe("STARTED\n");
    });
  });
  it("without the agent's image it stops instead of going on unchecked", () => {
    const r = spawnSync("bash", ["-c", ["set -e", ...hostBindGuardSteps(bound), "echo STARTED"].join("\n")], { encoding: "utf8", env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/update the agent/);
    expect(r.stdout).not.toContain("STARTED");
  });
});
