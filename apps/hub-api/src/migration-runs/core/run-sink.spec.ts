import { Logger } from "@nestjs/common";
import { RunSinkService, notificationType } from "./run-env.service";
import { renderEvent } from "../../notifications/event";
import en from "../../notifications/locales/en.json";

beforeAll(() => {
  jest.spyOn(Logger.prototype, "log").mockImplementation();
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
});

const base = { runId: "run-1", mode: "copy" as const, stepKey: "VERIFY", code: "step.waiting-approval" };

describe("a run that needs the owner reaches the team's channels", () => {
  const world = (dryRun = false) => {
    const fired: Array<{ teamId: string; type: string; ctx: Record<string, unknown> }> = [];
    const prisma = {
      migrationRun: { findUnique: async () => ({ targetServerId: "srv-1", campaign: "campaign-a", dryRun }) },
      server: { findUnique: async () => ({ name: "web-1" }) },
    };
    const notifications = { fireForEvent: async (teamId: string, type: string, ctx: Record<string, unknown>) => void fired.push({ teamId, type, ctx }) };
    const sink = new RunSinkService({ log: async () => undefined } as never, prisma as never, notifications as never);
    return { sink, fired };
  };

  it("an approval wait, a failure, a long wait and a moved server are sent with the server name; a timer wait and a dry run are not", async () => {
    const { sink, fired } = world();
    await sink.notify("team-1", { ...base, kind: "waiting", waitKind: "approval" });
    await sink.notify("team-1", { ...base, kind: "waiting", waitKind: "timer" });
    await sink.notify("team-1", { ...base, kind: "failed", code: "cutover.failed" });
    await sink.notify("team-1", { ...base, kind: "stuck-operator" });
    await sink.notify("team-1", { ...base, kind: "completed" });
    await sink.notify("team-1", { ...base, kind: "ponr-reached" });
    expect(fired.map((f) => f.type)).toEqual(["migration_run_waiting", "migration_run_failed", "migration_run_stuck", "migration_run_completed"]);
    expect(fired[0]).toEqual({ teamId: "team-1", type: "migration_run_waiting", ctx: { runId: "run-1", server: "web-1", campaign: "campaign-a", wait: "approval" } });
    const dry = world(true);
    await dry.sink.notify("team-1", { ...base, kind: "failed" });
    expect(dry.fired).toHaveLength(0);
  });

  it("the message is a sentence with links, never the hub's code", () => {
    const t = (key: string, params: Record<string, string | number> = {}) => {
      const v = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en);
      return typeof v === "string" ? v.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? "")) : key;
    };
    for (const [type, ctx] of [
      ["migration_run_waiting", { runId: "run-1", server: "web-1", campaign: "c-1", wait: "approval" }],
      ["migration_run_waiting", { runId: "run-1", server: "web-1", campaign: "c-1", wait: "session" }],
      ["migration_run_failed", { runId: "run-1", server: "web-1", campaign: "c-1" }],
      ["migration_campaign_held", { server: "web-1", campaign: "c-1", hold: "run-ended" }],
      ["migration_campaign_held", { server: "web-1", campaign: "c-1", hold: "start-refused" }],
    ] as const) {
      const m = renderEvent({ type, teamId: "team-1", ctx: { ...ctx } }, { webBaseUrl: "https://hub.example.com", t });
      expect(m.title).toContain(type === "migration_campaign_held" ? "c-1" : "web-1");
      expect(m.summary).not.toMatch(/migrationRun\.|step\.|\{/);
      expect(m.links?.[0]?.url).toMatch(/^https:\/\/hub\.example\.com\/import\/runs\//);
    }
    expect(notificationType({ ...base, kind: "waiting", waitKind: "operator" })).toBe("migration_run_waiting");
    // a run paused for lost rights says so, not "waiting for you for a long time"
    const lost = renderEvent({ type: "migration_run_stuck", teamId: "team-1", ctx: { runId: "run-1", server: "web-1", campaign: "", reason: "auth-lost" } }, { webBaseUrl: "https://hub.example.com", t });
    expect(lost.summary).toContain("no longer has the rights");
    expect(lost.summary).not.toContain("long time");
  });

  it("a run that lost the starter's rights is sent with its reason", async () => {
    const { sink, fired } = world();
    await sink.notify("team-1", { ...base, kind: "auth-lost" });
    expect(fired[0]).toMatchObject({ type: "migration_run_stuck", ctx: { reason: "auth-lost" } });
  });
});
