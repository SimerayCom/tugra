import { buildAgentView } from "./agent-coolify.mapper";
import { fixtureRead } from "../__fixtures__/agent-coolify.fixture";
import { mapApplication, parseCoolifyDeployments } from "./coolify-map";
import { planImport } from "../import-planner";
import type { ForeignFleet } from "../foreign-fleet";
import type { Row } from "../../coolify-takeover/coolify-agent-read";
import { AGENT_SECTIONS } from "../../coolify-takeover/coolify-agent-sql";

/** A read of the fixture with extra sections (rows as the agent's SQL returns them). */
function readWith(extra: Record<string, Row[]>) {
  const r = fixtureRead();
  for (const [k, v] of Object.entries(extra)) r.sections.set(k, v);
  return r;
}

describe("what Coolify runs around an app that a move must not miss", () => {
  it("the agent read asks for the additional destinations, the previews and the server's time zone", () => {
    const names = AGENT_SECTIONS.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["additional_destinations", "app_previews"]));
    expect(AGENT_SECTIONS.find((s) => s.name === "server_settings")!.plain).toContain("server_timezone");
  });

  it("an app Coolify also deploys to another server carries those servers, and the plan holds it back", () => {
    const view = buildAgentView(readWith({ additional_destinations: [{ id: 1, application_id: 7, server_id: 0, standalone_docker_id: 0, status: "running" }] }), "srv-agent");
    const row = view.route("/applications/app-web") as Record<string, unknown>;
    expect(row.additional_servers).toEqual([{ uuid: "srv-local", name: "localhost" }]);
    const app = mapApplication(row as never, { envs: [], volumes: [], serverRef: "srv-edge" });
    expect(app.additionalServers).toEqual(["localhost"]);
    expect(app.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "servers", level: "warn", reasonCode: "coolify_multi_server", reasonParams: { servers: "localhost" } })]));
    const fleet: ForeignFleet = { source: "coolify", apps: [app], databases: [], services: [], volumes: [], warnings: [] } as unknown as ForeignFleet;
    const plan = planImport(fleet, { sourceKind: "coolify" });
    expect(plan.items[0].risks).toContainEqual(expect.objectContaining({ level: "blocker", code: "app.multiServer" }));
  });

  it("an app on one server is unchanged", () => {
    const row = buildAgentView(fixtureRead(), "srv-agent").route("/applications/app-web") as Record<string, unknown>;
    expect(row).not.toHaveProperty("additional_servers");
    expect(mapApplication(row as never, { envs: [], volumes: [] })).not.toHaveProperty("additionalServers");
  });

  it("open pull-request previews are named as not moved; previews switched on with none open are said too", () => {
    const view = buildAgentView(readWith({ app_previews: [{ id: 1, application_id: 7, pull_request_id: 12, status: "running" }, { id: 2, application_id: 7, pull_request_id: 13, status: "running" }] }), "srv-agent");
    const app = mapApplication(view.route("/applications/app-web") as never, { envs: [], volumes: [] });
    expect(app.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "previews", level: "warn", reasonCode: "coolify_previews_listed", reasonParams: { count: 2, pullRequests: "#12, #13" } })]));
    // a read that has the count only (no numbers) still names the count
    const counted = mapApplication({ uuid: "a", previews_count: 3 } as never, { envs: [], volumes: [] });
    expect(counted.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "previews", reasonCode: "coolify_previews", reasonParams: { count: 3 } })]));
    const enabled = mapApplication({ uuid: "a", settings: { is_preview_deployments_enabled: true } } as never, { envs: [], volumes: [] });
    expect(enabled.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "previews", level: "info", reasonCode: "coolify_previews_enabled" })]));
  });

  it("a scheduled task answers with its server's time zone (the zone Coolify reads its schedule in)", () => {
    const r = readWith({
      server_settings: [{ server_id: 1, server_timezone: "Europe/Istanbul" }],
      scheduled_tasks: [{ id: 1, uuid: "tk1", name: "nightly", frequency: "daily", container: "worker", timeout: 300, enabled: true, application_id: 7, command_present: true }],
    });
    const tasks = buildAgentView(r, "srv-agent", { teamRef: "1" }).route("/applications/app-web/scheduled-tasks", undefined, true) as Array<Record<string, unknown>>;
    expect(tasks[0]).toMatchObject({ uuid: "tk1", container: "worker", timezone: "Europe/Istanbul" });
  });
});

describe("Coolify's deployment history is kept", () => {
  const rows: Row[] = [
    { id: 41, deployment_uuid: "dep-a", application_id: "7", status: "finished", commit: "0123456789abcdef0123456789abcdef01234567", commit_message: "fix: the header\nsecond line", is_webhook: true, created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-01T10:03:00Z", logs_present: true },
    { id: 42, deployment_uuid: "dep-b", application_id: "7", status: "failed", commit: "HEAD", is_api: true, rollback: false, created_at: "2026-10-02T10:00:00Z", updated_at: "2026-10-02T10:01:00Z", logs_present: true },
  ];

  it("the read keeps the newest deployments and never their log text", () => {
    const spec = AGENT_SECTIONS.find((s) => s.name === "deployments")!;
    expect(spec).toMatchObject({ table: "application_deployment_queues", newestFirst: true, present: ["logs"] });
    expect(spec.plain).not.toContain("logs");
  });

  it("the agent answers the app's history newest first, as Coolify's API does, without a log", () => {
    const view = buildAgentView(readWith({ deployments: rows }), "srv-agent");
    const body = view.route("/deployments/applications/app-web") as { count: number; deployments: Array<Record<string, unknown>> };
    expect(body.count).toBe(2);
    expect(body.deployments.map((d) => d.deployment_uuid)).toEqual(["dep-b", "dep-a"]);
    expect(JSON.stringify(body)).not.toMatch(/logs/);
    const app = mapApplication(view.route("/applications/app-web") as never, { envs: [], volumes: [] });
    expect(app.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "deployHistory", level: "info", reasonCode: "coolify_deploy_history", reasonParams: { count: 2 } })]));
  });

  it("a cut history is no warning that the plan is incomplete, but it says that older history is not kept", () => {
    const view = buildAgentView({ ...readWith({ deployments: rows }), truncated: ["deployments"] }, "srv-agent");
    expect(view.warnings.join(" ")).not.toMatch(/row limit/);
    expect(view.warnings.join(" ")).toMatch(/more than 20,000 deployments - only the newest were read, so older deployment history is not kept/);
    expect(buildAgentView(readWith({ deployments: rows }), "srv-agent").warnings.join(" ")).not.toMatch(/deployment history/);
  });

  it("parses to archive rows: a real commit only, the first line of the message, the trigger", () => {
    const out = parseCoolifyDeployments({ deployments: (buildAgentView(readWith({ deployments: rows }), "srv-agent").route("/deployments/applications/app-web") as { deployments: unknown[] }).deployments });
    expect(out[1]).toEqual({ ref: "dep-a", status: "finished", commitSha: "0123456789abcdef0123456789abcdef01234567", commitMessage: "fix: the header", trigger: "webhook", startedAt: new Date("2026-10-01T10:00:00Z"), finishedAt: new Date("2026-10-01T10:03:00Z"), logMissing: "no_consent" });
    expect(out[0]).toMatchObject({ ref: "dep-b", status: "failed", trigger: "api" });
    expect(out[0]).not.toHaveProperty("commitSha");
  });
});
