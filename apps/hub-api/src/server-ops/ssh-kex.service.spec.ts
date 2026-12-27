import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { FIXED_OPS } from "./fixed-ops";
import { SshKexService } from "./ssh-kex.service";

const PQ = "sntrup761x25519-sha512@openssh.com";
const read = (over: Partial<Record<"NOW" | "WANT" | "FILE" | "TIMER" | "INCLUDE" | "SYSTEMD" | "LOGINS", string>> = {}, extra: string[] = []) => {
  const v = { SSHD: "1", SYSTEMD: "1", INCLUDE: "1", VERSION: "OpenSSH_9.6p1", PORT: "22", NOW: `${PQ},curve25519-sha256`, WANT: PQ, FILE: "none", TIMER: "0", LOGINS: "1", ...over };
  return ["TUGRA_HOST_ENTERED", ...Object.entries(v).map(([k, x]) => `TUGRA_SK_${k}=${x}`), ...extra, "TUGRA_SK_END"].join("\n");
};
type Dest = { name: string; teamId: string; sftpHost: string; sftpPort: number | null };

function make(o: { reads?: string[]; trial?: string; keep?: string; undo?: string; dests?: Dest[]; denied?: boolean; dns?: Record<string, string[]> } = {}) {
  const reads = [...(o.reads ?? [read()])];
  const order: string[] = [];
  const names = new Map((["ssh.kex-read", "ssh.kex-trial", "ssh.kex-keep", "ssh.kex-undo"] as const).map((op) => [FIXED_OPS[op].build(), op]));
  const sendCommand = jest.fn(async (_s: string, script: string) => {
    const op = names.get(script);
    order.push(op ?? "unknown");
    const output = op === "ssh.kex-read" ? (reads.length > 1 ? reads.shift() : reads[0]) : `TUGRA_HOST_ENTERED\n${op === "ssh.kex-trial" ? o.trial : op === "ssh.kex-keep" ? o.keep : o.undo}`;
    return { exitCode: 0, output };
  });
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", publicIp: "203.0.113.10", publicIpv6: "2001:db8::10", reportedIps: ["10.0.0.5", "172.17.0.1"] }) },
    backupDestination: { findMany: jest.fn().mockResolvedValue(o.dests ?? []) },
  };
  const access = { requirePermission: o.denied ? jest.fn().mockRejectedValue(new ForbiddenException()) : jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn(async (e: { action: string }) => void order.push(`audit:${e.action}`)) };
  const dns = { resolve4: jest.fn(async (h: string) => o.dns?.[h] ?? []), resolve6: jest.fn(async (h: string) => {
      if (h === "broken.example.com") throw new Error("SERVFAIL");
      return [];
    }) };
  const ws = { supportsOp: () => false, agentSupports: () => false, sendOp: jest.fn(), sendCommand };
  return { svc: new SshKexService(prisma as never, access as never, audit as never, ws as never, dns as never), sendCommand, access, order };
}

describe("SshKexService", () => {
  it("reads what would stay and what would go, for somebody who may operate the server", async () => {
    const t = make({ reads: [read({}, ["TUGRA_SK_LOGIN 3 root 198.51.100.4"])] });
    expect(await t.svc.read("u1", "s1")).toEqual({
      state: "off",
      version: "OpenSSH 9.6p1",
      keeps: [PQ],
      drops: ["curve25519-sha256"],
      trialEndsAt: null,
      blocker: null,
      logins: [{ user: "root", address: "198.51.100.4", count: 3 }],
      sftpDestinations: { names: [], others: 0, unknown: 0 },
    });
    expect(t.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "servers:ops");
    expect(t.order).toEqual(["ssh.kex-read"]);
  });

  it("nothing reaches the server for somebody without the permission", async () => {
    const t = make({ denied: true });
    for (const call of [t.svc.read, t.svc.trial, t.svc.keep, t.svc.undo]) await expect(call.call(t.svc, "u1", "s1")).rejects.toThrow(ForbiddenException);
    expect(t.sendCommand).not.toHaveBeenCalled();
  });

  it("a trial is audited before it runs and says when it ends", async () => {
    const t = make({ reads: [read(), read({ FILE: "trial 1798300000", TIMER: "1", NOW: PQ })], trial: "TUGRA_SK_TRIAL=trial" });
    expect(await t.svc.trial("u1", "s1")).toMatchObject({ state: "trial", trialEndsAt: new Date(1798300000 * 1000).toISOString(), drops: [] });
    expect(t.order).toEqual(["ssh.kex-read", "audit:server.ssh_kex.trial", "ssh.kex-trial", "ssh.kex-read"]);
  });

  it("a trial whose timer is gone gives no end", async () => {
    expect(await make({ reads: [read({ FILE: "trial 1798300000", TIMER: "0", NOW: PQ })] }).svc.read("u1", "s1")).toMatchObject({ state: "trial", trialEndsAt: null });
  });

  it("a server that offers only hybrid key exchanges by itself needs nothing, and one that is on is not made a trial again", async () => {
    for (const [reads, state] of [[read({ NOW: PQ }), "native"], [read({ NOW: PQ, FILE: "kept" }), "on"]] as const) {
      const t = make({ reads: [reads] });
      expect((await t.svc.trial("u1", "s1")).state).toBe(state);
      expect(t.order).toEqual(["ssh.kex-read"]);
    }
  });

  it.each([
    [{ SYSTEMD: "0" }, "no_systemd"],
    [{ INCLUDE: "0" }, "no_include"],
    [{ WANT: "", NOW: "curve25519-sha256" }, "unsupported"],
  ] as const)("%o blocks the trial before anything is changed", async (over, blocker) => {
    const t = make({ reads: [read(over)] });
    expect((await t.svc.read("u1", "s1")).blocker).toBe(blocker);
    await expect(t.svc.trial("u1", "s1")).rejects.toThrow(ConflictException);
    expect(t.order).not.toContain("ssh.kex-trial");
  });

  it("Tugra's own SFTP backups to this server's sshd block it: by address or name, other teams' counted, but not on another port", async () => {
    const t = make({
      dns: { "backup.example.com": ["203.0.113.10"], "else.example.com": ["192.0.2.1"] },
      dests: [
        { name: "by-ip", teamId: "t1", sftpHost: "203.0.113.10", sftpPort: null },
        { name: "by-ipv6", teamId: "t1", sftpHost: "2001:DB8::10", sftpPort: 22 },
        { name: "other-team", teamId: "t2", sftpHost: "backup.example.com", sftpPort: 22 },
        { name: "container", teamId: "t1", sftpHost: "203.0.113.10", sftpPort: 2222 },
        { name: "elsewhere", teamId: "t1", sftpHost: "else.example.com", sftpPort: 22 },
      ],
    });
    const v = await t.svc.read("u1", "s1");
    expect(v.sftpDestinations).toEqual({ names: ["by-ip", "by-ipv6"], others: 1, unknown: 0 });
    expect(v.blocker).toBe("tugra_sftp");
    await expect(t.svc.trial("u1", "s1")).rejects.toThrow(/SFTP/);
    expect(t.order).not.toContain("ssh.kex-trial");
  });

  it("destinations of other teams alone are a warning with no names, and the trial still starts", async () => {
    const t = make({
      reads: [read(), read(), read({ FILE: "trial 1798300000", TIMER: "1", NOW: PQ })],
      trial: "TUGRA_SK_TRIAL=trial",
      dests: [{ name: "other-team", teamId: "t2", sftpHost: "203.0.113.10", sftpPort: 22 }],
    });
    const v = await t.svc.read("u1", "s1");
    expect(v.blocker).toBeNull();
    expect(v.sftpDestinations).toEqual({ names: [], others: 1, unknown: 0 });
    expect(JSON.stringify(v)).not.toContain("other-team");
    expect((await t.svc.trial("u1", "s1")).state).toBe("trial");
    expect(t.order).toContain("ssh.kex-trial");
  });

  it("a private address names this server within its team only, a Docker bridge address never, and a failed lookup is said", async () => {
    const t = make({
      dests: [
        { name: "private", teamId: "t1", sftpHost: "10.0.0.5", sftpPort: 22 },
        { name: "same-private-elsewhere", teamId: "t2", sftpHost: "10.0.0.5", sftpPort: 22 },
        { name: "bridge", teamId: "t1", sftpHost: "172.17.0.1", sftpPort: 22 },
        { name: "broken", teamId: "t1", sftpHost: "broken.example.com", sftpPort: 22 },
      ],
    });
    expect((await t.svc.read("u1", "s1")).sftpDestinations).toEqual({ names: ["private"], others: 0, unknown: 1 });
  });

  it("a trial the server took back is an error with its reason; no answer is not a success", async () => {
    await expect(make({ trial: "TUGRA_SK_TRIAL=probe_failed" }).svc.trial("u1", "s1")).rejects.toThrow(/test connection/);
    await expect(make({ trial: "" }).svc.trial("u1", "s1")).rejects.toThrow(ServiceUnavailableException);
  });

  it("keep and undo report what the server says", async () => {
    expect((await make({ reads: [read({ FILE: "kept", NOW: PQ })], keep: "TUGRA_SK_KEEP=kept" }).svc.keep("u1", "s1")).state).toBe("on");
    await expect(make({ keep: "TUGRA_SK_KEEP=gone" }).svc.keep("u1", "s1")).rejects.toThrow(/already ended/);
    await expect(make({ keep: "TUGRA_SK_KEEP=failed" }).svc.keep("u1", "s1")).rejects.toThrow(/still ends by itself/);
    await expect(make({ keep: "TUGRA_SK_KEEP=not_loaded" }).svc.keep("u1", "s1")).rejects.toThrow(/is kept, but sshd did not reload/);
    await expect(make({ keep: "" }).svc.keep("u1", "s1")).rejects.toThrow(/may be kept/);
    expect((await make({ undo: "TUGRA_SK_UNDO=undone" }).svc.undo("u1", "s1")).state).toBe("off");
    await expect(make({ undo: "TUGRA_SK_UNDO=reload_failed" }).svc.undo("u1", "s1")).rejects.toThrow(/sshd -t/);
  });

  it("a host that cannot be entered is an error, not an empty answer", async () => {
    await expect(make({ reads: ["TUGRA_HOST_UNAVAILABLE reason=userns"] }).svc.read("u1", "s1")).rejects.toThrow(ServiceUnavailableException);
  });
});
