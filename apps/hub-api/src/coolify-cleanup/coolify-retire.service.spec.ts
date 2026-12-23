import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { unwrapHostScript } from "../common/host-exec";
import type { CoolifyInventoryData } from "../coolify-takeover/coolify-inventory";
import { CoolifyRetireService } from "./coolify-retire.service";
import { RT, type RetireRow } from "./retire-scripts";
import { RK } from "./retire-key-scripts";

const SERVER = { id: "cmwu559ng0883k31cz86yzmi1", teamId: "t1", name: "edge-box", publicIp: "203.0.113.10", publicIpv6: null, hostname: "box", reportedIps: [] as string[] };
const HOST = { id: "hub", teamId: "t0", name: "coolify-host", publicIp: "203.0.113.1", publicIpv6: null, hostname: "coolify", reportedIps: [] as string[] };
const UUID = "srv5srv5srv5srv5srv5srv5";
const SECRET = "s3cr3t-key-9f3a";
const SHA = "c".repeat(64);

const inventory: CoolifyInventoryData = {
  v: 1,
  instance: { name: null, fqdn: null, ip: null, image: null },
  teams: [],
  servers: [
    { id: "0", uuid: "localhostlocalhostlocal0", name: "localhost", description: null, ip: "10.0.0.1", port: 22, user: "root", teamId: "1", isLocal: true, reachable: true, usable: true, buildServer: false, swarm: false, keyName: null, apps: 0, databases: 0, services: 0 },
    { id: "5", uuid: UUID, name: "northwind", description: null, ip: "203.0.113.10", port: 22, user: "root", teamId: "1", isLocal: false, reachable: true, usable: true, buildServer: false, swarm: false, keyName: null, apps: 1, databases: 0, services: 0 },
  ],
  projects: [],
  applications: [],
  databases: [],
  services: [],
  sharedVariables: [],
  scheduledTasks: [],
  backups: [],
  storages: [],
  gitSources: [],
  unavailable: [],
} as unknown as CoolifyInventoryData;

const before: RetireRow = { id: 5, uuid: UUID, name: "northwind", ip: "203.0.113.10", deleted: false, metadata: { os: "ubuntu" }, proxy: { type: "TRAEFIK" }, keyUuid: "keykeykeykeykeykeykeyke1", settings: { force_disabled: false, is_sentinel_enabled: true } };
const rowLine = (r: RetireRow) => `${RT.row}${Buffer.from(JSON.stringify(r)).toString("base64")}`;
const backupOut = (verified = true) =>
  [`${RT.file}coolify-db.dump 1200 ${SHA}`, `${RT.file}coolify-ssh.tar 10240 ${SHA}`, `${RT.verify}coolify-db.dump ${SHA}`, `${RT.verify}coolify-ssh.tar ${verified ? SHA : "d".repeat(64)}`, `mc: MC_HOST_tugra=https://AK:${SECRET}@x`].join("\n");

interface Opts {
  role?: string;
  cleanup?: { status: string; updatedAt?: Date } | null;
  dest?: { teamId: string; type: string; encryptionEnabled: boolean } | null;
  online?: boolean;
  read?: string;
  backup?: string;
  archive?: string;
  keys?: string;
  probe?: string;
  serverOnline?: boolean;
}

function make(o: Opts = {}) {
  const rows = new Map<string, Record<string, unknown>>();
  const sent: string[] = [];
  const audits: Array<{ action: string; meta?: Record<string, unknown> }> = [];
  const caps: Array<[string, boolean]> = [];
  const prisma = {
    server: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === SERVER.id ? SERVER : where.id === HOST.id ? HOST : null)) },
    coolifyInventory: { findMany: jest.fn(async () => [{ id: "i1", teamId: "t0", server: { teamId: "t0" }, serverId: HOST.id, snapshot: inventory, serverLinks: {}, readAt: new Date() }]) },
    coolifyCleanup: { findFirst: jest.fn(async () => (o.cleanup === undefined ? { status: "READY", updatedAt: new Date() } : o.cleanup && { updatedAt: new Date(), ...o.cleanup })) },
    backupDestination: {
      findUnique: jest.fn(async () => (o.dest === undefined ? { teamId: "t0", type: "S3", encryptionEnabled: true, encryptionKey: "ENC", s3Bucket: "b", s3Region: "r", s3Endpoint: "e.test", s3AccessKey: "ENC", s3SecretKey: "ENC", s3Prefix: "" } : o.dest)),
    },
    coolifyRetire: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `r${rows.size + 1}`, backupStamp: null, backup: [], before: null, failureCode: null, retiredAt: null, undoneAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        rows.set(row.id, row);
        return { ...row };
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (rows.get(where.id) ? { ...rows.get(where.id)! } : null)),
      findFirst: jest.fn(async ({ where }: { where: { serverId: string; teamId?: string; OR?: unknown } }) => {
        const list = [...rows.values()].filter((r) => r.serverId === where.serverId && (!where.teamId || r.teamId === where.teamId)).reverse();
        if (!where.OR) return list[0] ?? null;
        return list.find((r) => ["RETIRED", "BACKING_UP", "ARCHIVING", "UNDOING"].includes(r.status as string)) ?? null;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.get(where.id)!;
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: string; OR?: unknown }; data: Record<string, unknown> }) => {
        const row = rows.get(where.id);
        if (!row || row.status !== where.status) return { count: 0 };
        if (where.OR && row.keyState === "REMOVING") return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  const access = { teamRole: jest.fn(async () => o.role ?? "OWNER"), teamIds: jest.fn(async () => ["t0", "t1"]) };
  const audit = { log: jest.fn(async (a: { action: string; meta?: Record<string, unknown> }) => void audits.push(a)) };
  const agentWs = {
    isOnline: jest.fn((id: string) => (id === SERVER.id ? o.serverOnline !== false : o.online !== false)),
    sendCommand: jest.fn(async (id: string, raw: string, capability: string) => {
      expect(capability).toBe("coolify_cleanup");
      const script = unwrapHostScript(raw);
      sent.push(script);
      // the key removal is the only thing that runs on the server itself; everything else runs on the Coolify host
      if (script.includes("authorized_keys")) {
        expect(id).toBe(SERVER.id);
        return { exitCode: 0, output: o.keys ?? `${RK.keys}2 1 1 0 ok\n${RK.harden}no` };
      }
      expect(id).toBe(HOST.id);
      if (script.includes("ssh-keygen -y")) return { exitCode: 0, output: `${RK.fp}SHA256:${"k".repeat(43)}` };
      if (script.includes("BatchMode=yes")) return { exitCode: 0, output: o.probe ?? `${RK.probe}denied` };
      if (script.includes("begin transaction read only")) return { exitCode: 0, output: o.read ?? rowLine(before) };
      if (script.includes("pg_dump")) return { exitCode: 0, output: o.backup ?? backupOut() };
      if (script.includes("force_stop")) return { exitCode: 0, output: o.archive ?? RT.archived };
      if (script.includes("is_reachable = true")) return { exitCode: 0, output: RT.undone };
      return { exitCode: 1, output: "unexpected" };
    }),
  };
  const servers = { setRunCapability: jest.fn(async (id: string, _c: string, on: boolean) => (caps.push([id, on]), true)) };
  const crypto = { decrypt: jest.fn(() => SECRET) };
  const scans = { refresh: jest.fn().mockResolvedValue(true) };
  const svc = new CoolifyRetireService(prisma as never, access as never, audit as never, agentWs as never, servers as never, crypto as never, scans as never);
  return { svc, rows, sent, audits, caps, prisma, scans };
}

const start = (m: ReturnType<typeof make>, confirm = SERVER.name) => m.svc.start("u1", SERVER.id, { confirm, destinationId: "d1" });

describe("CoolifyRetireService", () => {
  it("backs up, verifies, then archives: in that order, on the Coolify host, under the cleanup capability given and taken back", async () => {
    const m = make();
    const v = await start(m);
    expect(v.status).toBe("BACKING_UP");
    await m.svc.settled(v.id);
    const done = await m.svc.get("u1", v.id);
    expect(done.status).toBe("RETIRED");
    expect(m.scans.refresh).toHaveBeenCalledWith(SERVER.id, "retire"); // the server's stored scan is refreshed
    expect(done.undoable).toBe(true);
    expect(done.backup.map((f) => f.verified)).toEqual([true, true]);
    expect(done.hostCopy).toMatch(/^\/root\/tugra-backups\/coolify-retire\/\d{8}T\d{6}Z$/);
    expect(m.sent.map((s) => (s.includes("read only") ? "read" : s.includes("pg_dump") ? "backup" : s.includes("force_stop") ? "archive" : "?"))).toEqual(["read", "backup", "archive"]);
    expect(m.sent[2]).toContain(`'tugra_server_id', '${SERVER.id}'`);
    expect(m.caps).toEqual([[HOST.id, true], [HOST.id, false]]);
    expect(m.audits.map((a) => a.action)).toEqual(["coolify.retire.start", "coolify.retire.backup", "coolify.retire.done"]);
    // no secret of the destination reaches a stored row or the audit trail
    expect(JSON.stringify([...m.rows.values(), m.audits])).not.toContain(SECRET);
  });

  it("an upload that does not read back with the same sha stops before the archive", async () => {
    const m = make({ backup: backupOut(false) });
    const v = await start(m);
    await m.svc.settled(v.id);
    const done = await m.svc.get("u1", v.id);
    expect(done).toMatchObject({ status: "FAILED", failureCode: "backup_unverified", undoable: false });
    expect(m.sent.some((s) => s.includes("force_stop"))).toBe(false);
  });

  it("a row Coolify no longer has (or deleted) stops before the backup", async () => {
    const m = make({ read: rowLine({ ...before, deleted: true }) });
    const v = await start(m);
    await m.svc.settled(v.id);
    expect((await m.svc.get("u1", v.id)).failureCode).toBe("coolify_row_missing");
    expect(m.sent).toHaveLength(1);
  });

  it("an archive that does not reach its marker is a failure, never a retired server", async () => {
    const m = make({ archive: "ERROR: tugra: no single live server row" });
    const v = await start(m);
    await m.svc.settled(v.id);
    expect(await m.svc.get("u1", v.id)).toMatchObject({ status: "FAILED", failureCode: "archive_failed" });
  });

  it("refuses before anything runs: wrong name, no owner, no complete checklist, a destination that is not S3 / encrypted / the host team's", async () => {
    await expect(start(make(), "edge")).rejects.toBeInstanceOf(BadRequestException);
    await expect(start(make({ role: "ADMIN" }))).rejects.toBeInstanceOf(ForbiddenException);
    const code = async (o: Opts) => start(make(o)).then(() => null, (e: ConflictException) => (e.getResponse() as { code: string }).code);
    expect(await code({ cleanup: null })).toBe("check_first");
    expect(await code({ cleanup: { status: "INCOMPLETE" } })).toBe("check_first");
    expect(await code({ cleanup: { status: "READY", updatedAt: new Date(Date.now() - 3600_000) } })).toBe("check_first");
    expect(await code({ cleanup: { status: "CLEANED", updatedAt: new Date(Date.now() - 86400_000) } })).toBeNull();
    expect(await code({ dest: { teamId: "t1", type: "S3", encryptionEnabled: true } })).toBe("destination_other_team");
    expect(await code({ dest: { teamId: "t0", type: "LOCAL", encryptionEnabled: true } })).toBe("destination_not_s3");
    expect(await code({ dest: { teamId: "t0", type: "S3", encryptionEnabled: false } })).toBe("destination_not_encrypted");
  });

  it("a retired server is not retired twice, and the undo puts the row back from what was read before", async () => {
    const m = make();
    const v = await start(m);
    await m.svc.settled(v.id);
    await expect(start(m)).rejects.toBeInstanceOf(ConflictException);
    const undone = await m.svc.undo("u1", v.id);
    expect(undone).toMatchObject({ status: "UNDONE", undoable: false });
    const undo = m.sent[m.sent.length - 1];
    expect(undo).toContain(Buffer.from(JSON.stringify(before.metadata)).toString("base64"));
    expect(undo).toContain("is_sentinel_enabled = true");
    // and it may be retired again afterwards
    await expect(start(m)).resolves.toMatchObject({ status: "BACKING_UP" });
  });

  const retired = async (o: Opts = {}) => {
    const m = make(o);
    const v = await start(m);
    await m.svc.settled(v.id);
    return { m, id: v.id };
  };

  it("after the server went to another team, the old team's retire is gone for the new one and cannot touch the server", async () => {
    const { m, id } = await retired();
    m.prisma.server.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === HOST.id ? HOST : { ...SERVER, teamId: "t2" }));
    m.sent.length = 0;
    expect(await m.svc.latest("u1", SERVER.id)).toBeNull();
    await expect(m.svc.removeKey("u1", id, { confirm: SERVER.name, harden: true })).rejects.toBeInstanceOf(NotFoundException);
    await expect(m.svc.undo("u1", id)).rejects.toBeInstanceOf(NotFoundException);
    expect(m.sent).toEqual([]);
    // the new team retires it from its own Coolify, on its own check
    await expect(start(m)).resolves.toMatchObject({ status: "BACKING_UP" });
    expect(m.prisma.coolifyCleanup.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { serverId: SERVER.id, teamId: "t2" } }));
    await m.svc.settled((await m.svc.latest("u1", SERVER.id))!.id);
  });

  it("a server removed from Tugra can still be put back in Coolify", async () => {
    const { m, id } = await retired();
    m.prisma.server.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === HOST.id ? HOST : null));
    await expect(m.svc.undo("u1", id)).resolves.toMatchObject({ status: "UNDONE" });
  });

  it("takes Coolify's key off the server through the server's own agent, checks the server now refuses it, and the undo goes away", async () => {
    const { m, id } = await retired();
    const v = await m.svc.removeKey("u1", id, { confirm: SERVER.name, harden: true });
    expect(v.key).toMatchObject({ state: "REMOVED", before: 2, removed: 1, after: 1, result: "ok", passwords: "no", probe: "denied" });
    expect(v.key?.backup).toMatch(/^\/root\/tugra-backups\/authorized_keys-\d{8}T\d{6}Z$/);
    expect(v.undoable).toBe(false);
    await expect(m.svc.undo("u1", id)).rejects.toBeInstanceOf(ConflictException);
    const keyScripts = m.sent.slice(3);
    expect(keyScripts.map((s) => (s.includes("ssh-keygen -y") ? "fp" : s.includes("authorized_keys") ? "remove" : s.includes("BatchMode") ? "probe" : "?"))).toEqual(["fp", "remove", "probe"]);
    expect(keyScripts[1]).toContain("PasswordAuthentication no");
    expect(keyScripts[2]).toContain("-p 22 root@203.0.113.10");
  });

  it("the last key is never taken out, and a server that still takes Coolify's key is a failure", async () => {
    let { m, id } = await retired({ keys: `${RK.keys}1 0 1 0 last_key` });
    expect((await m.svc.removeKey("u1", id, { confirm: SERVER.name, harden: true })).failureCode).toBe("key_last");
    expect(m.sent.some((s) => s.includes("BatchMode"))).toBe(false);
    ({ m, id } = await retired({ probe: `${RK.probe}accepted` }));
    const v = await m.svc.removeKey("u1", id, { confirm: SERVER.name, harden: false });
    expect(v).toMatchObject({ failureCode: "key_still_accepted", key: { state: "FAILED", probe: "accepted" } });
  });

  it("refuses before anything runs: not retired, wrong name, a line that is not a public key, the server's agent offline", async () => {
    const m = make({ backup: backupOut(false) });
    const v = await start(m);
    await m.svc.settled(v.id);
    const code = (p: Promise<unknown>) => p.then(() => null, (e: ConflictException | BadRequestException) => (e.getResponse() as { code: string }).code);
    expect(await code(m.svc.removeKey("u1", v.id, { confirm: SERVER.name, harden: true }))).toBe("not_retired");
    const r = await retired({ serverOnline: false });
    expect(await code(r.m.svc.removeKey("u1", r.id, { confirm: "edge", harden: true }))).toBe("confirm_name_mismatch");
    expect(await code(r.m.svc.removeKey("u1", r.id, { confirm: SERVER.name, harden: true, addPublicKey: "command=\"sh\" ssh-ed25519 AAAA" }))).toBe("invalid_public_key");
    expect(await code(r.m.svc.removeKey("u1", r.id, { confirm: SERVER.name, harden: true }))).toBe("server_agent_offline");
  });
});
