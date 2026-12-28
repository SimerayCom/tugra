/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConflictException } from "@nestjs/common";
import { IAM_INNER, IAM_PERL, buildObjIamScript, type ObjSides } from "./obj-scripts";
import { parseIam } from "./obj-parse";
import { ObjMigrationRunnerService } from "./obj-migration-runner.service";
import { ObjectMigrationsService } from "./object-migrations.service";
import { makeFakePrisma } from "./testing/fake-prisma";

const ID = "ckobjmigabcdefghijklmnop";
const sides: ObjSides = {
  src: { endpoint: "https://src.example.com", accessKey: "SRC-ADMIN", secretKey: "SRC-SECRET-VALUE" },
  dst: { endpoint: "https://dst.example.com", accessKey: "DST-ADMIN", secretKey: "DST-SECRET-VALUE" },
};
const SECRET = "IAM-SECRET-MUST-NOT-PRINT";

const SOURCE_IAM = {
  "policies.json": { consoleAdmin: {}, readwrite: {}, "app-rw": { Statement: [] } },
  "users.json": { alice: { secretKey: SECRET, status: "enabled" }, bob: { secretKey: SECRET, status: "enabled" }, "SRC-ADMIN": { secretKey: SECRET, status: "enabled" } },
  "groups.json": { devs: { status: "enabled", members: ["alice", "SRC-ADMIN"] } },
  "svcaccts.json": { "alice-svc": { parent: "alice", secretKey: SECRET }, "root-svc": { parent: "the-root-user", secretKey: SECRET } },
  "user_mappings.json": { alice: { policy: "app-rw" }, "SRC-ADMIN": { policy: "consoleAdmin" } },
  "group_mappings.json": { devs: { policy: "app-rw" }, "cn=ldap,dc=x": { policy: "readwrite" } },
  "stsuser_mappings.json": { temp: { policy: "readwrite" } },
};
const DEST_IAM = { "policies.json": { consoleAdmin: {} }, "users.json": { bob: { secretKey: SECRET } }, "groups.json": {}, "svcaccts.json": {} };

const MAKE_ZIP = String.raw`
use strict; use IO::Compress::Zip; use JSON::PP;
my ($json, $out) = @ARGV; open my $f, '<', $json or die; my $all = JSON::PP->new->decode(do { local $/; <$f> });
my $z;
for my $n (sort keys %$all) {
  if ($z) { $z->newStream(Name => "iam-assets/$n"); } else { $z = IO::Compress::Zip->new($out, Name => "iam-assets/$n"); }
  $z->print(JSON::PP->new->encode($all->{$n}));
}
$z->close;
`;
const READ_ZIP = String.raw`
use strict; use IO::Uncompress::Unzip; use JSON::PP;
my $u = IO::Uncompress::Unzip->new($ARGV[0]) or die; my %all; my $s = 1;
while ($s > 0) { my $n = $u->getHeaderInfo->{Name}; my ($d, $b) = ('', ''); while (($s = $u->read($b)) > 0) { $d .= $b } $n =~ s{.*/}{}; $all{$n} = JSON::PP->new->decode($d); $s = $u->nextStream(); }
print JSON::PP->new->encode(\%all);
`;

/** Runs the helper's program with a stand-in `mc` that serves prepared exports and keeps what was imported. */
function sandbox(opts: { refuses?: "mappings" | "members" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "objiam-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const exe = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  for (const [side, iam] of Object.entries({ src: SOURCE_IAM, dst: DEST_IAM })) {
    writeFileSync(join(dir, `${side}.json`), JSON.stringify(iam));
    spawnSync("perl", ["-e", MAKE_ZIP, join(dir, `${side}.json`), join(dir, `${side}.zip`)]);
  }
  // an import that ends well but leaves entries of the destination as they were
  if (opts.refuses) {
    const kept = {
      ...DEST_IAM,
      "users.json": { alice: {}, bob: {} },
      "policies.json": { consoleAdmin: {}, "app-rw": {} },
      "svcaccts.json": { "alice-svc": {} },
      "groups.json": { devs: { members: opts.refuses === "members" ? [] : ["alice"] } },
      "user_mappings.json": opts.refuses === "mappings" ? {} : { alice: { policy: "app-rw" } },
      "group_mappings.json": { devs: { policy: "app-rw" } },
    };
    writeFileSync(join(dir, "kept.json"), JSON.stringify(kept));
    spawnSync("perl", ["-e", MAKE_ZIP, join(dir, "kept.json"), join(dir, "kept.zip")]);
  }
  exe("timeout", 'shift; exec "$@"');
  exe(
    "mc",
    [
      'case "$4" in',
      `  export) echo "$PWD" >> '${dir}/cwds'; cp '${dir}'/"$5".zip "./$5-iam-info.zip" ;;`,
      `  import) cp "$6" '${dir}/imported.zip' && cp ${opts.refuses ? `'${dir}/kept.zip'` : '"$6"'} '${dir}/dst.zip' ;;`,
      "esac",
    ].join("\n"),
  );
  const run = (mode: "plan" | "apply", overwrite: boolean, seen = "-") =>
    spawnSync("bash", ["-c", IAM_INNER, "iam", mode, overwrite ? "1" : "0", IAM_PERL, seen], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, MC_HOST_src: "https://SRC-ADMIN:SRC-SECRET-VALUE@src.example.com/", MC_HOST_dst: "https://DST-ADMIN:DST-SECRET-VALUE@dst.example.com/" },
    });
  const imported = () => (existsSync(join(dir, "imported.zip")) ? JSON.parse(spawnSync("perl", ["-e", READ_ZIP, join(dir, "imported.zip")], { encoding: "utf8" }).stdout) : null);
  const workDirsLeft = () =>
    readFileSync(join(dir, "cwds"), "utf8")
      .split("\n")
      .filter(Boolean)
      .filter((d) => existsSync(d));
  return { run, imported, workDirsLeft, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const framed = (stdout: string) => `${stdout}TUGRA_OBJ_IAM_END\n`;

describe("the users-and-policies helper", () => {
  it("a check names and counts what would move, imports nothing, prints no secret and leaves no export behind", () => {
    const s = sandbox();
    try {
      const r = s.run("plan", false);
      const p = parseIam(framed(r.stdout));
      expect(p.error).toBeNull();
      expect(p.kinds!.users).toEqual({ total: 2, conflicts: 1, names: [{ name: "bob", exists: true }, { name: "alice", exists: false }] });
      expect(p.kinds!.policies).toEqual({ total: 1, conflicts: 0, names: [{ name: "app-rw", exists: false }] });
      expect(p.kinds!.groups.total).toBe(1);
      expect(p.kinds!.svcaccts).toEqual({ total: 1, conflicts: 0, names: [{ name: "alice-svc", exists: false }] });
      expect(p.skippedServiceAccounts).toBe(1);
      expect(r.stdout + r.stderr).not.toContain(SECRET);
      expect(s.imported()).toBeNull();
      expect(s.workDirsLeft()).toEqual([]);
    } finally {
      s.done();
    }
  });

  it("refuses to overwrite names on the destination unless asked, and then leaves out what never moves", () => {
    const s = sandbox();
    try {
      const refused = parseIam(framed(s.run("apply", false).stdout));
      expect(refused).toMatchObject({ error: "conflicts", applied: false });
      expect(s.imported()).toBeNull();

      const unseen = parseIam(framed(s.run("apply", true).stdout));
      expect(unseen).toMatchObject({ error: "conflicts", applied: false });
      expect(s.imported()).toBeNull();

      const moved = parseIam(framed(s.run("apply", true, refused.seen!).stdout));
      expect(moved).toMatchObject({ error: null, applied: true });
      const zip = s.imported();
      expect(Object.keys(zip["users.json"]).sort()).toEqual(["alice", "bob"]);
      expect(Object.keys(zip["policies.json"])).toEqual(["app-rw"]);
      expect(zip["groups.json"].devs.members).toEqual(["alice"]);
      expect(Object.keys(zip["svcaccts.json"])).toEqual(["alice-svc"]);
      expect(Object.keys(zip["user_mappings.json"])).toEqual(["alice"]);
      expect(Object.keys(zip["group_mappings.json"])).toEqual(["devs"]);
      expect(zip["stsuser_mappings.json"]).toBeUndefined();
      expect(s.workDirsLeft()).toEqual([]);
    } finally {
      s.done();
    }
  });

  it.each(["mappings", "members"] as const)("an import that keeps the old %s is not reported as moved", (refuses) => {
    const s = sandbox({ refuses });
    try {
      const seen = parseIam(framed(s.run("plan", false).stdout)).seen!;
      expect(parseIam(framed(s.run("apply", true, seen).stdout))).toMatchObject({ error: "verify", applied: false });
      expect(s.workDirsLeft()).toEqual([]);
    } finally {
      s.done();
    }
  });

  it("the host script keeps the export inside a removed, unlogged helper and puts no credential in the docker line", () => {
    const script = buildObjIamScript(sides, { id: ID, mode: "plan", overwrite: false });
    expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" }).status).toBe(0);
    const run = script.split("\n").find((l) => l.startsWith("timeout 600 docker run"))!;
    expect(run).toContain("--rm");
    expect(run).toContain("--log-driver none");
    expect(script).not.toContain("-v /");
    expect(script.split("\n").filter((l) => !l.startsWith("export MC_HOST_")).join("\n")).not.toContain("SECRET-VALUE");
    expect(() => buildObjIamScript(sides, { id: "x;rm", mode: "plan", overwrite: false })).toThrow();
  });
});

describe("parseIam", () => {
  const counts = ["users", "groups", "policies", "svcaccts"].map((k) => `TUGRA_OBJ_IAM_COUNT ${k} 0 0`);

  it("truncated or partial output is never a success", () => {
    expect(parseIam([...counts, "TUGRA_OBJ_IAM_APPLIED"].join("\n"))).toMatchObject({ applied: false, error: "incomplete" });
    expect(parseIam([counts[0], "TUGRA_OBJ_IAM_END"].join("\n"))).toMatchObject({ kinds: null, error: "incomplete" });
  });

  it("keeps the first known error and maps an unknown one to the generic code", () => {
    expect(parseIam("TUGRA_OBJ_IAM_ERR export-src\nTUGRA_OBJ_IAM_END")).toMatchObject({ error: "export-src", kinds: null });
    expect(parseIam("TUGRA_OBJ_IAM_ERR whatever\nTUGRA_OBJ_IAM_END").error).toBe("helper");
  });
});

describe("runner and service", () => {
  const counts = ["users", "groups", "policies", "svcaccts"].map((k) => `TUGRA_OBJ_IAM_COUNT ${k} 1 0`);
  const name = `TUGRA_OBJ_IAM_NAME users 0 ${Buffer.from("alice").toString("base64")}`;
  const crypto = { encrypt: (v: string) => v, decrypt: (v: string) => v };

  async function setup(reply: string[]) {
    const { prisma } = makeFakePrisma();
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: reply.join("\n") });
    const runner = new ObjMigrationRunnerService(prisma as never, { sendCommand } as never, crypto as never, audit as never);
    const perms = new Set(["apps:config"]);
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), membershipAccess: jest.fn().mockResolvedValue({ role: "OWNER", teamRole: null, restrictedAccess: false }), membershipPermissions: jest.fn().mockResolvedValue(perms) };
    const svc = new ObjectMigrationsService(prisma as never, access as never, audit as never, crypto as never, runner as never);
    const m = await prisma.objectMigration.create({ data: { teamId: "t", createdById: "u", name: "m", targetServerId: "s", status: "PREFLIGHTED", srcEndpoint: sides.src.endpoint, srcAccessKeyEnc: "a", srcSecretKeyEnc: "b", dstEndpoint: sides.dst.endpoint, dstAccessKeyEnc: "c", dstSecretKeyEnc: "d" } });
    return { svc, runner, audit, access, sendCommand, id: m.id as string };
  }

  it("a move needs a check first; both are recorded and audited by counts, without names in the audit", async () => {
    const h = await setup([...counts, name, "TUGRA_OBJ_IAM_APPLIED", "TUGRA_OBJ_IAM_END"]);
    await expect(h.svc.moveIam("u", h.id, {})).rejects.toBeInstanceOf(ConflictException);
    expect(h.sendCommand).not.toHaveBeenCalled();
    const checked = await h.svc.checkIam("u", h.id);
    expect(checked.iam).toMatchObject({ error: null, movedAt: null, kinds: { users: { total: 1, names: [{ name: "alice", exists: false }] } } });
    const moved = await h.svc.moveIam("u", h.id, {});
    expect(moved.iam!.movedAt).toEqual(expect.any(String));
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "object_migration.iam_move", meta: expect.objectContaining({ overwrite: false, users: 1 }) }));
    expect(JSON.stringify(h.audit.log.mock.calls)).not.toContain("alice");
    expect(moved.iam!.kinds!.users).toEqual({ total: 1, conflicts: 1, names: [{ name: "alice", exists: true }] });
  });

  it("a move whose answer is lost is recorded as incomplete and audited", async () => {
    const h = await setup([...counts, name, "TUGRA_OBJ_IAM_END"]);
    await h.svc.checkIam("u", h.id);
    h.sendCommand.mockRejectedValueOnce(new Error("command timed out"));
    await expect(h.svc.moveIam("u", h.id, {})).rejects.toThrow("command timed out");
    expect((await h.svc.get("u", h.id)).iam).toMatchObject({ error: "incomplete", movedAt: null, kinds: null });
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "object_migration.iam_move", meta: { overwrite: false, error: "incomplete" } }));
  });

  it("a move hands back the digest of the last check, which no view carries", async () => {
    const seen = "a".repeat(64);
    const h = await setup([...counts, name, `TUGRA_OBJ_IAM_SEEN ${seen}`, "TUGRA_OBJ_IAM_END"]);
    const checked = await h.svc.checkIam("u", h.id);
    expect(JSON.stringify(checked)).not.toContain(seen);
    await h.svc.moveIam("u", h.id, { overwriteExisting: true });
    expect(h.sendCommand.mock.calls[1][1]).toContain(` ${seen} </dev/null`);
  });

  it("the migration cannot be deleted while users and policies are being moved", async () => {
    const h = await setup([]);
    jest.spyOn(h.runner, "iamBusy").mockReturnValue(true);
    await expect(h.svc.remove("u", h.id)).rejects.toBeInstanceOf(ConflictException);
    expect(h.sendCommand).not.toHaveBeenCalled();
  });

  it("someone who can only read gets the counts without the names", async () => {
    const h = await setup([...counts, name, "TUGRA_OBJ_IAM_END"]);
    await h.svc.checkIam("u", h.id);
    h.access.membershipPermissions.mockResolvedValue(new Set());
    const v = await h.svc.get("reader", h.id);
    expect(v.iam!.kinds!.users).toEqual({ total: 1, conflicts: 0, names: [] });
  });

  it("a denied permission stops both before the agent is asked", async () => {
    const h = await setup([]);
    h.access.requirePermission.mockRejectedValue(new Error("denied"));
    await expect(h.svc.checkIam("u2", h.id)).rejects.toThrow("denied");
    await expect(h.svc.moveIam("u2", h.id, {})).rejects.toThrow("denied");
    expect(h.sendCommand).not.toHaveBeenCalled();
  });
});
