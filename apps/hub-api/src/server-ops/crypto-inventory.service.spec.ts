import { generateKeyPairSync } from "node:crypto";
import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { CryptoInventoryService } from "./crypto-inventory.service";

const KEY = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
const OUTPUT = ["TUGRA_HOST_ENTERED", "TUGRA_CI_SSHD=1", "TUGRA_CI_ALG kexalgorithms mlkem768x25519-sha256,curve25519-sha256", "TUGRA_CI_ACME=read", "TUGRA_CI_CERT 2 id-ecPublicKey 256", "TUGRA_CI_END"].join("\n");

function make(o: { output?: string; refuse?: boolean } = {}) {
  const prisma = { server: { findUnique: jest.fn(async () => ({ id: "s1", teamId: "t1", agentPublicKey: KEY })) } };
  const access = { requirePermission: jest.fn(async () => { if (o.refuse) throw new ForbiddenException(); }) };
  const audit = { log: jest.fn(async () => undefined) };
  const ws = { sendCommand: jest.fn(async () => ({ exitCode: 0, output: o.output ?? OUTPUT })) };
  return { svc: new CryptoInventoryService(prisma as never, access as never, audit as never, ws as never), access, audit, ws };
}

describe("CryptoInventoryService", () => {
  it("asks for servers:ops and records the read before anything is sent", async () => {
    const t = make({ refuse: true });
    await expect(t.svc.read("u1", "s1")).rejects.toThrow(ForbiddenException);
    expect(t.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "servers:ops");
    expect(t.ws.sendCommand).not.toHaveBeenCalled();
  });

  it("gives one line per thing and status", async () => {
    const t = make();
    const v = await t.svc.read("u1", "s1");
    expect(t.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "server.crypto_inventory.read", target: "s1" });
    expect(v.lines.filter((l) => l.item === "ssh_kex").map((l) => [l.status, l.names])).toEqual([
      ["pq_hybrid", ["mlkem768x25519-sha256"]],
      ["classical", ["curve25519-sha256"]],
    ]);
    expect(v.lines).toContainEqual({ item: "proxy_certificate", names: ["ECDSA"], bits: 256, count: 2, status: "classical" });
    expect(v.lines).toContainEqual({ item: "agent_identity", names: ["Ed25519"], bits: null, count: null, status: "classical" });
    // what could not be read says so instead of being left out
    expect(v.lines).toContainEqual({ item: "ssh_macs", names: [], bits: null, count: null, status: "unknown" });
  });

  it("says so when the host could not be reached", async () => {
    await expect(make({ output: "TUGRA_HOST_UNAVAILABLE reason=no-image" }).svc.read("u1", "s1")).rejects.toThrow(ServiceUnavailableException);
  });
});
