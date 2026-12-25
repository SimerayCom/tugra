import { ForbiddenException } from "@nestjs/common";
import type { TeamAccessService } from "../common/team-access.service";
import { ApplicationsController } from "./applications.controller";
import { ApplicationsService } from "./applications.service";

describe("creating an app that starts right away", () => {
  const body = { name: "web", serverId: "s1", image: "nginx" };
  const mk = () => {
    const apps = { create: jest.fn().mockResolvedValue({ id: "a1" }), createFromTemplate: jest.fn().mockResolvedValue({ id: "a1" }) };
    const ctrl = Object.assign(Object.create(ApplicationsController.prototype) as object, { apps }) as unknown as ApplicationsController;
    return { apps, ctrl };
  };

  it("needs the deploy scope next to write; without `deploy` write is enough", () => {
    for (const scopes of [["write"], ["read", "write"], ["write", "read:secrets"]]) {
      const { ctrl, apps } = mk();
      const user = { userId: "u1", scopes };
      for (const call of [() => ctrl.create(user, { ...body, deploy: true }), () => ctrl.fromTemplate(user, "redis", { name: "r", serverId: "s1", deploy: true })]) {
        expect(call).toThrow(ForbiddenException);
        try {
          call();
        } catch (e) {
          expect((e as ForbiddenException).getResponse()).toMatchObject({ message: "insufficient token scope", missingScopes: ["deploy"] });
        }
      }
      expect(apps.create).not.toHaveBeenCalled();
      expect(apps.createFromTemplate).not.toHaveBeenCalled();
      void ctrl.create(user, body);
      void ctrl.create(user, { ...body, deploy: false });
      void ctrl.fromTemplate(user, "redis", { name: "r", serverId: "s1" });
      expect(apps.create).toHaveBeenCalledTimes(2);
      expect(apps.createFromTemplate).toHaveBeenCalledTimes(1);
    }
  });

  it("a session, an admin token and a write+deploy token create and start in one call", () => {
    for (const scopes of [["*"], ["admin"], ["write", "deploy"]]) {
      const { ctrl, apps } = mk();
      void ctrl.create({ userId: "u1", scopes }, { ...body, deploy: true });
      void ctrl.fromTemplate({ userId: "u1", scopes }, "redis", { name: "r", serverId: "s1", deploy: true });
      expect(apps.create).toHaveBeenCalledTimes(1);
      expect(apps.createFromTemplate).toHaveBeenCalledTimes(1);
    }
  });

  it("the member needs apps:deploy on the server's team too, and nothing is created without it", async () => {
    const requirePermission = jest.fn(async (_u: string, _t: string, p: string) => {
      if (p === "apps:deploy") throw new ForbiddenException("insufficient permission");
    });
    const create = jest.fn();
    const svc = Object.assign(Object.create(ApplicationsService.prototype) as object, {
      prisma: { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }) }, application: { create } },
      access: { requirePermission } as unknown as TeamAccessService,
      catalog: { get: () => ({ slug: "redis" }) },
    }) as unknown as ApplicationsService;
    await expect(svc.create("u1", { ...body, deploy: true })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.createFromTemplate("u1", "redis", { name: "r", serverId: "s1", deploy: true })).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
  });
});
