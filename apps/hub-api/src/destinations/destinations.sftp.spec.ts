import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { DestinationsService } from "./destinations.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CreateDestinationSchema, SftpHostKeySchema, UpdateDestinationSchema } from "./dto";
import { buildKeyManifest } from "./key-manifest";

const HOSTKEY = "Ab+/".repeat(10) + "xyz";
const pem = (kind: string, body: string) => `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----\n`;
const openssh = (cipher: string) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(cipher.length);
  return pem("OPENSSH PRIVATE KEY", Buffer.concat([Buffer.from("openssh-key-v1\0"), len, Buffer.from(cipher), Buffer.alloc(16)]).toString("base64"));
};
const base = { teamId: "t1", name: "d", type: "SFTP", sftpHost: "files.example.com", sftpUsername: "backup", sftpPassword: "pw", sftpPath: "tugra/db", sftpHostKey: `SHA256:${HOSTKEY}=` };
const ok = (over: object) => CreateDestinationSchema.safeParse({ ...base, ...over }).success;

describe("SFTP destination input", () => {
  it("strips the SHA256: prefix and padding from the fingerprint", () => {
    expect(CreateDestinationSchema.parse(base)).toMatchObject({ sftpHostKey: HOSTKEY });
  });

  it("needs host, username, directory, fingerprint and exactly one credential", () => {
    for (const f of ["sftpHost", "sftpUsername", "sftpPath", "sftpHostKey", "sftpPassword"]) expect(ok({ [f]: undefined })).toBe(false);
    expect(ok({ sftpPrivateKey: openssh("none") })).toBe(false);
    expect(ok({ sftpPassword: undefined, sftpPrivateKey: openssh("none") })).toBe(true);
    expect(ok({ sftpPassword: undefined, sftpPrivateKey: pem("RSA PRIVATE KEY", "MIIEowIBAAKCAQEA") })).toBe(true);
  });

  it("refuses an encrypted key, a scheme, loopback, a bad port, '..' and odd characters", () => {
    const key = (k: string) => ok({ sftpPassword: undefined, sftpPrivateKey: k });
    expect(key(openssh("aes256-ctr"))).toBe(false);
    expect(key(pem("ENCRYPTED PRIVATE KEY", "MIIE"))).toBe(false);
    expect(key(pem("RSA PRIVATE KEY", "Proc-Type: 4,ENCRYPTED\nMIIE"))).toBe(false);
    expect(key("ssh-ed25519 AAAA")).toBe(false);
    for (const sftpHost of ["sftp://x", "x:22", "a b", "localhost", "127.0.0.1", "::1"]) expect([sftpHost, ok({ sftpHost })]).toEqual([sftpHost, false]);
    for (const sftpHost of ["10.0.0.5", "2001:db8::1", "[2001:db8::1]", "nas.lan"]) expect([sftpHost, ok({ sftpHost })]).toEqual([sftpHost, true]);
    for (const sftpPath of ["a/../b", "..", "a b", "a;b", "~/x"]) expect([sftpPath, ok({ sftpPath })]).toEqual([sftpPath, false]);
    expect(ok({ sftpPath: "/srv/backups/db_1.x" })).toBe(true);
    expect(ok({ sftpPort: 0 })).toBe(false);
    expect(ok({ sftpPort: 65536 })).toBe(false);
    expect(ok({ sftpUsername: "a:b" })).toBe(false);
    expect(ok({ sftpPassword: "a\nb" })).toBe(false);
    expect(SftpHostKeySchema.safeParse({ teamId: "t", host: "localhost", port: 22 }).error?.issues[0].message).toContain("localhost means the agent container");
  });

  it("an update takes the credential and the host key, not the server or directory", () => {
    expect(UpdateDestinationSchema.safeParse({ sftpPassword: "n", sftpHostKey: HOSTKEY }).success).toBe(true);
    expect(UpdateDestinationSchema.safeParse({ sftpHost: "other" }).success).toBe(false);
    expect(UpdateDestinationSchema.safeParse({ sftpPath: "other" }).success).toBe(false);
    expect(UpdateDestinationSchema.safeParse({ sftpPassword: "n", sftpPrivateKey: openssh("none") }).success).toBe(false);
  });
});

describe("DestinationsService: SFTP", () => {
  const crypto = { encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, "") } as unknown as CryptoService;
  const requirePermission = jest.fn().mockResolvedValue(undefined);
  const access = { requirePermission, teamRole: jest.fn().mockResolvedValue("OWNER") } as unknown as TeamAccessService;
  const svcOf = (prisma: unknown, agentWs: unknown = {}) => new DestinationsService(prisma as PrismaService, access, { log: jest.fn() } as unknown as AuditService, crypto, agentWs as AgentWsServer);
  const row = { id: "d1", teamId: "t1", name: "d", type: "SFTP", sftpHost: "h", sftpPort: 22, sftpUsername: "u", sftpPassword: "enc:pw", sftpPrivateKey: null, sftpPath: "p", sftpHostKey: HOSTKEY, encryptionEnabled: false, encryptionKey: null, createdAt: new Date() };
  const prismaWith = (current: object = row) => ({
    server: { findFirst: jest.fn().mockResolvedValue({ id: "s1" }) },
    backupDestination: {
      findUnique: jest.fn().mockResolvedValue(current),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...row, ...data })),
      update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...current, ...data })),
    },
  });

  it("stores the credential encrypted, defaults the port and never returns it", async () => {
    const prisma = prismaWith();
    const res = await svcOf(prisma).create("u1", CreateDestinationSchema.parse({ ...base, encryptionEnabled: false }));
    expect(prisma.backupDestination.create.mock.calls[0][0].data).toMatchObject({ sftpPort: 22, sftpPassword: "enc:pw", sftpPrivateKey: null, sftpHostKey: HOSTKEY });
    expect(res).toMatchObject({ type: "SFTP", sftpHost: "files.example.com", sftpPort: 22, sftpUsername: "backup", sftpPath: "tugra/db", sftpHostKey: HOSTKEY, hasCredentials: true });
    expect(res).not.toHaveProperty("sftpPassword");
    expect(res).not.toHaveProperty("sftpPrivateKey");
  });

  it("rotating to a key clears the password; fields of another type are refused", async () => {
    const prisma = prismaWith();
    await svcOf(prisma).update("u1", "d1", { sftpPrivateKey: "KEY" });
    expect(prisma.backupDestination.update.mock.calls[0][0].data).toEqual({ sftpPrivateKey: "enc:KEY", sftpPassword: null });
    await expect(svcOf(prisma).update("u1", "d1", { s3Region: "x" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svcOf(prismaWith({ ...row, type: "S3" })).update("u1", "d1", { sftpHostKey: HOSTKEY })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("reads the host key from an online server, behind the integrations permission", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: `curl: (60) ... Remote ${HOSTKEY}= is not equal to A` });
    await expect(svcOf(prismaWith(), { sendCommand }).readSftpHostKey("u1", { teamId: "t1", host: "h", port: 22 })).resolves.toEqual({ fingerprint: HOSTKEY, serverId: "s1" });
    expect(requirePermission).toHaveBeenLastCalledWith("u1", "t1", "integrations");
    expect(sendCommand.mock.calls[0][1]).not.toContain("user =");

    await expect(svcOf(prismaWith(), { sendCommand: jest.fn().mockResolvedValue({ output: "curl: (7) no route" }) }).readSftpHostKey("u1", { teamId: "t1", host: "h", port: 22 })).rejects.toBeInstanceOf(BadGatewayException);
    const none = prismaWith();
    none.server.findFirst.mockResolvedValue(null);
    await expect(svcOf(none, { sendCommand }).readSftpHostKey("u1", { teamId: "t1", host: "h", port: 22 })).rejects.toBeInstanceOf(ConflictException);
    requirePermission.mockRejectedValueOnce(new ForbiddenException());
    const spy = jest.fn();
    await expect(svcOf(prismaWith(), { sendCommand: spy }).readSftpHostKey("u1", { teamId: "t1", host: "h", port: 22 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(spy).not.toHaveBeenCalled();
  });

  it("the connection test writes and removes on the server, sent as sensitive, and explains a changed host key", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    await expect(svcOf(prismaWith(), { sendCommand }).testConnection("u1", "d1")).resolves.toMatchObject({ ok: true, message: "Connection OK" });
    expect(sendCommand.mock.calls[0][1]).toContain("sftp://h:22/~/p/.tugra-test-");
    expect(sendCommand.mock.calls[0][6]).toEqual({ sensitive: true });
    sendCommand.mockResolvedValue({ exitCode: 60, output: "curl: (60) mismatch" });
    await expect(svcOf(prismaWith(), { sendCommand }).testConnection("u1", "d1")).resolves.toMatchObject({ ok: false, message: expect.stringContaining("host key does not match") });
  });

  it("a refused key says which key types a server takes", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 67, output: "curl: (67) Authentication failure" });
    const keyRow = { ...row, sftpPassword: null, sftpPrivateKey: "enc:-----BEGIN RSA PRIVATE KEY-----" };
    await expect(svcOf(prismaWith(keyRow), { sendCommand }).testConnection("u1", "d1")).resolves.toMatchObject({ ok: false, message: expect.stringContaining("ed25519 or ECDSA") });
    await expect(svcOf(prismaWith(), { sendCommand }).testConnection("u1", "d1")).resolves.toMatchObject({ ok: false, message: expect.not.stringContaining("ed25519") });
  });

  it("the key manifest says where the backups are, without the credential", async () => {
    const prisma = { backupDestination: { findMany: jest.fn().mockResolvedValue([{ ...row, encryptionEnabled: true, encryptionKey: "enc:gpg" }]) } };
    const { manifest } = await buildKeyManifest(prisma as unknown as PrismaService, crypto, "secrets-key");
    expect(manifest.destinations[0].sftp).toEqual({ host: "h", port: 22, username: "u", path: "p" });
    expect(JSON.stringify(manifest)).not.toContain('"pw"');
  });
});
