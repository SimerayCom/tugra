/**
 * Real-bash run of the key removal against a scratch /root (the script's absolute paths are pointed at a temp dir) with real ssh-keygen keys:
 * only Coolify's line goes, the owner's key is added once, the last key is never taken out, and the backup is written first.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RetireKeyInputError, buildKeyProbeScript, buildKeyRemoveScript, isPublicKeyLine, parseFingerprint, parseKeyRemove, parseProbe, RK } from "./retire-key-scripts";

const ok = spawnSync("bash", ["-c", "command -v ssh-keygen >/dev/null && echo ok"]).stdout?.toString().trim() === "ok";
const d = ok ? describe : describe.skip;
const STAMP = "20261203T091000Z";

const keygen = (dir: string, name: string): { pub: string; fp: string } => {
  const f = join(dir, name);
  spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", f]);
  const pub = readFileSync(`${f}.pub`, "utf8").trim();
  const fp = spawnSync("ssh-keygen", ["-lf", `${f}.pub`]).stdout.toString().split(" ")[1];
  return { pub, fp };
};

d("coolify key removal (real bash, real ssh-keygen)", () => {
  let dir: string;
  let root: string;
  let coolify: { pub: string; fp: string };
  let other: { pub: string; fp: string };
  let owner: { pub: string; fp: string };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-rk-"));
    coolify = keygen(dir, "coolify");
    other = keygen(dir, "acil");
    owner = keygen(dir, "owner");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    root = join(dir, `root-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(root, ".ssh"), { recursive: true });
  });
  const run = (script: string): string => {
    // point /root at the scratch dir; chown is not ours to do here
    const s = script.split("/root/").join(`${root}/`).replace(/chown root:root "\$T"; /g, "");
    const r = spawnSync("bash", ["-c", s], { encoding: "utf8" });
    return r.stdout + r.stderr;
  };
  const ak = () => readFileSync(join(root, ".ssh", "authorized_keys"), "utf8");

  it("takes out only Coolify's line, keeps every other key and comment, and backs the file up first", () => {
    writeFileSync(join(root, ".ssh", "authorized_keys"), `# keys\n${coolify.pub}\n${other.pub}\n`);
    const res = parseKeyRemove(run(buildKeyRemoveScript(coolify.fp, STAMP)));
    expect(res).toMatchObject({ before: 2, removed: 1, after: 1, added: false, state: "ok", harden: null });
    expect(ak()).toBe(`# keys\n${other.pub}\n`);
    expect(readFileSync(join(root, "tugra-backups", `authorized_keys-${STAMP}`), "utf8")).toContain(coolify.pub);
    expect(readdirSync(join(root, ".ssh")).filter((f) => f.startsWith(".ak."))).toEqual([]);
  });

  it("never takes out the last key; with the owner's key added in the same step it does", () => {
    writeFileSync(join(root, ".ssh", "authorized_keys"), `${coolify.pub}\n`);
    expect(parseKeyRemove(run(buildKeyRemoveScript(coolify.fp, STAMP)))).toMatchObject({ removed: 0, after: 1, state: "last_key" });
    expect(ak()).toBe(`${coolify.pub}\n`);
    const res = parseKeyRemove(run(buildKeyRemoveScript(coolify.fp, STAMP, { addPublicKey: owner.pub })));
    expect(res).toMatchObject({ before: 1, removed: 1, after: 1, added: true, state: "ok" });
    expect(ak()).toBe(`${owner.pub}\n`);
    // run again: the owner's key is not added twice, and there is nothing of Coolify's left
    expect(parseKeyRemove(run(buildKeyRemoveScript(coolify.fp, STAMP, { addPublicKey: owner.pub })))).toMatchObject({ added: false, removed: 0, state: "none" });
    expect(ak()).toBe(`${owner.pub}\n`);
  });

  it("a server with no authorized_keys says so and changes nothing", () => {
    expect(parseKeyRemove(run(buildKeyRemoveScript(coolify.fp, STAMP))).state).toBe("nofile");
    expect(existsSync(join(root, ".ssh", "authorized_keys"))).toBe(false);
  });
});

describe("coolify key scripts (pure)", () => {
  it("validates every value before it reaches a shell", () => {
    expect(() => buildKeyRemoveScript("SHA256:x'; rm -rf /", STAMP)).toThrow(RetireKeyInputError);
    expect(() => buildKeyRemoveScript(`SHA256:${"A".repeat(43)}`, STAMP, { addPublicKey: "command=\"sh\" ssh-ed25519 AAAA" })).toThrow(RetireKeyInputError);
    expect(() => buildKeyProbeScript("k".repeat(24), "1.2.3.4; reboot", 22, "root")).toThrow(RetireKeyInputError);
    expect(() => buildKeyProbeScript("k".repeat(24), "203.0.113.7", 22, "root$(id)")).toThrow(RetireKeyInputError);
    expect(isPublicKeyLine(`ssh-ed25519 ${"A".repeat(68)} me@laptop`)).toBe(true);
    expect(isPublicKeyLine(`from="10.0.0.1" ssh-ed25519 ${"A".repeat(68)}`)).toBe(false);
  });

  it("reads the fingerprint, the probe and the hardening answers", () => {
    const fp = `SHA256:${"a".repeat(43)}`;
    expect(parseFingerprint(`${RK.fp}${fp}\n`)).toBe(fp);
    expect(parseFingerprint(`${RK.fp}missing`)).toBe("missing");
    expect(parseFingerprint("garbage")).toBe("unreadable");
    expect(parseProbe(`${RK.probe}denied`)).toBe("denied");
    expect(parseProbe(`${RK.probe}accepted`)).toBe("accepted");
    expect(parseProbe("")).toBe("unreachable");
    expect(parseKeyRemove(`${RK.keys}2 1 1 0 ok\n${RK.harden}no`)).toMatchObject({ state: "ok", harden: "no" });
    const s = buildKeyRemoveScript(fp, STAMP, { harden: true });
    expect(s).toContain("PasswordAuthentication no");
    expect(s).toContain("sshd -t");
    expect(s).toContain('if [ "$kept" -lt 1 ]');
  });
});
