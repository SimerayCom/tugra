import { ExpiryRunnerService } from "./expiry-runner.service";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";

function make(prisma: Partial<PrismaService>, fire = jest.fn().mockResolvedValue(undefined)) {
  const notifications = { fireForEvent: fire } as unknown as NotificationsService;
  const svc = new ExpiryRunnerService(prisma as PrismaService, notifications);
  return { svc, fire };
}

function inDays(n: number): Date {
  return new Date(Date.now() + n * 86_400_000 + 3600_000); // +1h so floor lands on n
}

describe("ExpiryRunnerService", () => {
  describe("crossedThreshold", () => {
    it("is the nearest threshold the remaining days are at or under, only the first time it is crossed", () => {
      const { svc } = make({});
      expect(svc.crossedThreshold(30, null)).toBeNull();
      expect(svc.crossedThreshold(15, null)).toBeNull();
      for (const [days, want] of [[14, 14], [10, 14], [7, 7], [5, 7], [3, 3], [2, 3], [1, 1], [0, 1], [-2, 1]] as const) expect(svc.crossedThreshold(days, null)).toBe(want);
      expect(svc.crossedThreshold(5, 7)).toBeNull(); // 7 was already warned
      expect(svc.crossedThreshold(2, 7)).toBe(3); // the next one is crossed
      expect(svc.crossedThreshold(0, 1)).toBeNull();
    });
  });

  describe("checkTokens", () => {
    it("warns the owner's teams when a token hits a threshold", async () => {
      const prisma = {
        apiToken: { findMany: jest.fn().mockResolvedValue([{ id: "t1", name: "ci", userId: "u1", expiresAt: inDays(7) }]), update: jest.fn().mockResolvedValue({}) },
        membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "team1" }, { teamId: "team2" }]) },
      } as unknown as PrismaService;
      const { svc, fire } = make(prisma);
      await svc.checkTokens();
      expect(fire).toHaveBeenCalledWith("team1", "token_expiring", expect.objectContaining({ tokenName: "ci" }));
      expect(fire).toHaveBeenCalledWith("team2", "token_expiring", expect.objectContaining({ tokenName: "ci", days: 7 }));
    });

    const tokenRun = (days: number, warned: number | null) => {
      const prisma = {
        apiToken: { findMany: jest.fn().mockResolvedValue([{ id: "t1", name: "ci", userId: "u1", expiresAt: inDays(days), expiryWarnedDays: warned }]), update: jest.fn().mockResolvedValue({}) },
        membership: { findMany: jest.fn().mockResolvedValue([{ teamId: "team1" }]) },
      };
      const { svc, fire } = make(prisma as unknown as PrismaService);
      return { svc, fire, update: prisma.apiToken.update };
    };

    it("a check that missed the exact day still warns once the remaining time is under the threshold, and records it", async () => {
      const { svc, fire, update } = tokenRun(5, null);
      await svc.checkTokens();
      expect(fire).toHaveBeenCalledTimes(1);
      expect(fire).toHaveBeenCalledWith("team1", "token_expiring", expect.objectContaining({ days: 5 }));
      expect(update).toHaveBeenCalledWith({ where: { id: "t1" }, data: { expiryWarnedDays: 7 } });
    });

    it("warns once per threshold: a second run under the same threshold is silent, the next threshold warns again", async () => {
      const again = tokenRun(5, 7);
      await again.svc.checkTokens();
      expect(again.fire).not.toHaveBeenCalled();
      expect(again.update).not.toHaveBeenCalled();
      const next = tokenRun(2, 7);
      await next.svc.checkTokens();
      expect(next.fire).toHaveBeenCalledTimes(1);
      expect(next.update).toHaveBeenCalledWith({ where: { id: "t1" }, data: { expiryWarnedDays: 3 } });
    });

    it("a token that is already past a threshold warns for the nearest one only, not for each one it skipped", async () => {
      const { svc, fire } = tokenRun(0, null);
      await svc.checkTokens();
      expect(fire).toHaveBeenCalledTimes(1);
    });

    it("a token whose expiry moved far away (renewed) forgets what it was warned about", async () => {
      const { svc, fire, update } = tokenRun(60, 1);
      await svc.checkTokens();
      expect(fire).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({ where: { id: "t1" }, data: { expiryWarnedDays: null } });
    });

    it("ignores tokens far from expiry", async () => {
      const prisma = {
        apiToken: { findMany: jest.fn().mockResolvedValue([{ id: "t1", name: "ci", userId: "u1", expiresAt: inDays(30) }]), update: jest.fn() },
        membership: { findMany: jest.fn() },
      } as unknown as PrismaService;
      const { svc, fire } = make(prisma);
      await svc.checkTokens();
      expect(fire).not.toHaveBeenCalled();
    });
  });

  describe("checkSsl", () => {
    it("warns when a cert is within a threshold window", async () => {
      const prisma = {
        application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", teamId: "team1", domain: "x.io" }]), update: jest.fn().mockResolvedValue({}) },
      } as unknown as PrismaService;
      const { svc, fire } = make(prisma);
      jest.spyOn(svc, "probeDomain").mockResolvedValue({ state: "expiring", daysRemaining: 3, validTo: null, issuer: null });
      await svc.checkSsl();
      expect(fire).toHaveBeenCalledWith("team1", "ssl_expiring", expect.objectContaining({ domain: expect.stringContaining("x.io") }));
    });

    const sslRun = (days: number | null, warned: number | null) => {
      const prisma = {
        application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", teamId: "team1", domain: "x.io", sslWarnedDays: warned }]), update: jest.fn().mockResolvedValue({}) },
      };
      const { svc, fire } = make(prisma as unknown as PrismaService);
      jest.spyOn(svc, "probeDomain").mockResolvedValue({ state: "expiring", daysRemaining: days, validTo: null, issuer: null });
      return { svc, fire, update: prisma.application.update };
    };

    it("a certificate checked between two thresholds still warns, once", async () => {
      const first = sslRun(10, null);
      await first.svc.checkSsl();
      expect(first.fire).toHaveBeenCalledTimes(1);
      expect(first.fire).toHaveBeenCalledWith("team1", "ssl_expiring", expect.objectContaining({ days: 10 }));
      expect(first.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { sslWarnedDays: 14 } });
      const second = sslRun(9, 14);
      await second.svc.checkSsl();
      expect(second.fire).not.toHaveBeenCalled();
    });

    it("an expired certificate warns once; a renewed one forgets its warnings; an unreadable one changes nothing", async () => {
      const expired = sslRun(-3, null);
      await expired.svc.checkSsl();
      expect(expired.fire).toHaveBeenCalledTimes(1);
      const renewed = sslRun(80, 1);
      await renewed.svc.checkSsl();
      expect(renewed.fire).not.toHaveBeenCalled();
      expect(renewed.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { sslWarnedDays: null } });
      const unreadable = sslRun(null, 3);
      await unreadable.svc.checkSsl();
      expect(unreadable.update).not.toHaveBeenCalled();
    });

    it("skips healthy certs and probe errors", async () => {
      const prisma = {
        application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", teamId: "team1", domain: "ok.io" }, { id: "a2", teamId: "team1", domain: "err.io" }]) },
      } as unknown as PrismaService;
      const { svc, fire } = make(prisma);
      jest.spyOn(svc, "probeDomain").mockImplementation((host) =>
        Promise.resolve(
          host === "ok.io"
            ? { state: "ok", daysRemaining: 30, validTo: null, issuer: null }
            : { state: "error", daysRemaining: null, validTo: null, issuer: null },
        ),
      );
      await svc.checkSsl();
      expect(fire).not.toHaveBeenCalled();
    });
  });
});
