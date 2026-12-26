import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEXT_DEPLOY_MARKER, CHECK_EXIT, buildReleaseCheckScript, buildUpdateFactsScript, hostPath, parseReleaseCheck, parseUpdateFacts } from "./release-check-script";

const DIGEST = "a".repeat(64);
const plan = { project: "tugra", version: "0.2.0", digest: DIGEST, id: "0123456789ab" };
const LIB = join(__dirname, "..", "..", "..", "..", "scripts", "lib");
const report = { version: "0.2.0", total: 3, stopping: [{ appId: "a", name: "n", serverId: "s", setting: "options", reason: "r", fix: null, already: false }], unread: [], more: 0 };
const line = `${NEXT_DEPLOY_MARKER}${gzipSync(JSON.stringify(report)).toString("base64")}`;

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "release-check-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const docker = (cases: string[]) => {
  writeFileSync(join(dir, "docker"), ["#!/bin/bash", `printf '%s\\n' "$*" >> ${dir}/calls`, 'case "$1 $2" in', ...cases, "esac"].join("\n"));
  chmodSync(join(dir, "docker"), 0o755);
};
const sh = (script: string) => spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir } });
const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "");

describe("asking the new release (the script, run by a real shell)", () => {
  const release = (o: { hub?: string; have?: boolean; pull?: string; label?: string; run?: string } = {}) =>
    docker([
      `"ps "*) echo "${o.hub ?? "c1 tugra-hub-api-1"}";;`,
      `"image inspect") case "$*" in *Labels*) echo "${o.label ?? "0.2.0"}";; *) ${o.have ? "exit 0" : "exit 1"};; esac;;`,
      `"pull "*) ${o.pull ?? "exit 0"};;`,
      `"inspect -f") printf 'DATABASE_URL=postgresql://u:s3cret@db/x\\nSECRETS_ENCRYPTION_KEY=k3y\\nJWT_ACCESS_SECRET=other\\nPATH=/bin\\n';;`,
      `"run --rm") f="$(printf '%s' "$*" | sed 's/.*--env-file \\([^ ]*\\) .*/\\1/')"; cp "$f" ${dir}/env; ls -l "$f" | cut -c1-10 > ${dir}/mode; ${o.run ?? `echo noise; echo '${line}'`};;`,
    ]);

  it("runs the signed image once, read-only, and hands back its report", () => {
    release();
    const r = sh(buildReleaseCheckScript(plan));
    expect(r.status).toBe(0);
    expect(parseReleaseCheck(r.stdout)).toEqual(report);
    const run = calls().split("\n").find((l) => l.startsWith("run "))!;
    expect(run).toContain(`ghcr.io/simeraycom/tugra-hub@sha256:${DIGEST}`);
    for (const flag of ["--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--network container:c1", "--memory 512m"]) expect(run).toContain(flag);
    expect(run).not.toMatch(/ -v | --mount | --privileged/);
  });
  it("hands over only the settings it needs, in a private file that is gone afterwards; none is on a command line or in the output", () => {
    release();
    const r = sh(buildReleaseCheckScript(plan));
    expect(readFileSync(join(dir, "env"), "utf8").split("\n").filter(Boolean).map((l) => l.split("=")[0])).toEqual(["DATABASE_URL", "SECRETS_ENCRYPTION_KEY"]);
    expect(readFileSync(join(dir, "mode"), "utf8").trim()).toBe("-rw-------");
    const file = /--env-file (\S+)/.exec(calls())![1];
    expect(existsSync(file)).toBe(false);
    expect(calls() + r.stdout + r.stderr).not.toMatch(/s3cret|k3y/);
  });
  it.each([
    ["the hub's container is not found", { hub: "" }, "no_hub_container"],
    ["the image cannot be downloaded", { pull: "exit 1" }, "pull_failed"],
    ["the image is another release", { label: "0.1.9" }, "wrong_image"],
    ["the release has no such check", { run: "exit 25" }, "no_check_in_release"],
    ["it takes too long", { run: "exit 124" }, "too_slow"],
    ["it fails", { run: "exit 1" }, "run_failed"],
  ])("%s: the reason, and no report", (_n, o, reason) => {
    release(o);
    const r = sh(buildReleaseCheckScript(plan));
    expect(CHECK_EXIT[r.status!]).toBe(reason);
    expect(parseReleaseCheck(r.stdout)).toBeNull();
  });
  it("refuses a digest, a version or a repository it does not know the form of", () => {
    expect(() => buildReleaseCheckScript({ ...plan, digest: "x" })).toThrow();
    expect(() => buildReleaseCheckScript({ ...plan, version: "1'; id" })).toThrow();
    expect(() => buildReleaseCheckScript({ ...plan, repo: "a b" })).toThrow();
  });
  it("a report that is cut or not of this form is no report", () => {
    expect(parseReleaseCheck(line.slice(0, -20))).toBeNull();
    expect(parseReleaseCheck(`${NEXT_DEPLOY_MARKER}${gzipSync('{"stopping":[]}').toString("base64")}`)).toBeNull();
    expect(parseReleaseCheck("")).toBeNull();
  });
});

describe("the room and the copies, by the update helper's own functions", () => {
  /** The script the helper would get, run here against the real scripts/lib with a stand-in checkout. */
  const facts = (env: string, o: { avail?: number; dumps?: string[] } = {}) => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    spawnSync("cp", ["-R", LIB, join(repo, "scripts", "lib")]);
    writeFileSync(join(repo, ".env"), env);
    mkdirSync(join(repo, "backups"), { recursive: true });
    for (const d of o.dumps ?? []) writeFileSync(join(repo, "backups", d), "12345");
    docker([
      `"ps "*) echo "u1 tugra-updater";;`,
      `"exec -i") shift 3; exec "$@";;`,
      `"inspect -f") case "$*" in *Mounts*) echo /opt/tugra;; *) echo sha256:img;; esac;;`,
      `"info --format") case "$2$3" in *DockerRootDir*) echo ${dir};; esac;;`,
      `"compose "*) cat >/dev/null; echo 1000000;;`, // like the real one, it reads the stdin it is given,
    ]);
    writeFileSync(join(dir, "df"), `#!/bin/bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 9 9 ${o.avail ?? 90_000_000} 1%% /\\n'\n`);
    chmodSync(join(dir, "df"), 0o755);
    const script = buildUpdateFactsScript("tugra", "0.1.0").replaceAll("/repo", repo);
    const r = sh(script);
    return { r, out: parseUpdateFacts(r.stdout.replaceAll(repo, "/repo")) };
  };

  it("says where the copy goes, which is the newest and that there is room", () => {
    const { out } = facts("TUGRA_VERSION=0.1.0\n", { dumps: ["pre-update-0.0.9-to-0.1.0-20260101T000000Z.dump"] });
    expect(out).toMatchObject({
      checkout: "/opt/tugra", snapshotOn: true, snapshotDir: "/opt/tugra/backups",
      lastSnapshot: { path: "/opt/tugra/backups/pre-update-0.0.9-to-0.1.0-20260101T000000Z.dump", bytes: 5, at: expect.stringMatching(/Z$/) },
      disk: { state: "ok", haveBytes: 90_000_000 * 1024 },
    });
    expect(out.disk!.needBytes).toBeGreaterThan(0);
  });
  it("too little room is short, with both numbers and the place; nothing is cleaned up for it", () => {
    const { out } = facts("TUGRA_VERSION=0.1.0\n", { avail: 1000 });
    expect(out.disk).toEqual({ state: "short", needBytes: expect.any(Number), haveBytes: 1000 * 1024, path: dir });
    expect(calls()).not.toMatch(/ rmi|image rm|prune/);
  });
  it("a copy and a disk check that are switched off are said to be off", () => {
    const { out } = facts("TUGRA_VERSION=0.1.0\nPRE_UPDATE_BACKUP=0\nTUGRA_DISK_CHECK=0\n");
    expect(out.snapshotOn).toBe(false);
    expect(out.lastSnapshot).toBeNull();
    expect(out.disk!.state).toBe("off");
  });
  it("without an answer everything is unknown", () => {
    expect(parseUpdateFacts("TUGRA_FACT error=no-updater\n")).toEqual({ checkout: null, snapshotOn: null, snapshotDir: null, lastSnapshot: null, disk: null });
  });
  it("a path of the helper is told as the path on the server", () => {
    expect(hostPath("/repo/backups/x", "/opt/tugra")).toBe("/opt/tugra/backups/x");
    expect(hostPath("/repo/backups/x", null)).toBe("backups/x"); // from the install's folder: /repo is no path on the server
    expect(hostPath("/repo", null)).toBe(".");
    expect(hostPath("/repository/x", "/opt/tugra")).toBe("/repository/x");
    expect(hostPath("/var/lib/docker", "/opt/tugra")).toBe("/var/lib/docker");
    expect(hostPath("", "/opt/tugra")).toBeNull();
  });
});
