import { ForbiddenException } from "@nestjs/common";
import { COOLIFY_IMPORT_READ_CLASSES } from "@tugra/shared";
import { AgentCoolifySource, APPLY_CLASSES, PUSH_CLASSES, SETTINGS_CLASSES } from "./agent-coolify.source";
import { AgentCoolifyClient } from "./agent-coolify.client";
import { AgentSecretStore } from "./agent-secrets";
import { planImport } from "../import-planner";
import { CANARY, OPENED, secretsRead } from "../__fixtures__/agent-secrets.fixture";
import { fakePort } from "../__fixtures__/agent-secrets-port";

const T1 = ["env", "shared_env", "db_credentials", "service_compose", "task_command"] as const;

function make(o: { granted?: any; opened?: Record<string, string>; codes?: Record<string, string>; teamRef?: string; noStore?: boolean } = {}) {
  const port = fakePort({ granted: o.granted === undefined ? [...T1] : o.granted, opened: o.opened ?? OPENED, codes: o.codes });
  const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
  const client = new AgentCoolifyClient({ read: async () => secretsRead() }, "srv-agent", { teamRef: o.teamRef ?? "1" });
  const source = new AgentCoolifySource(client, o.noStore ? undefined : store);
  return { port, store, source };
}

describe("AgentCoolifySource with the owner's consent: as complete as a read:sensitive token", () => {
  describe("the plan sees compose text, and nothing else of what is sealed", () => {
    it("carries a compose app's and a service's compose text when the owner consented, and not otherwise", async () => {
      const withConsent = await make().source.discover();
      expect(withConsent.apps.find((a) => a.sourceRef === "app-stack")?.composeFile).toBe(CANARY.composeStack);
      expect(withConsent.services.find((s) => s.sourceRef === "svc-analytics")?.composeFile).toBe(CANARY.composeSvc);
      const without = await make({ granted: null }).source.discover();
      expect(without.apps.find((a) => a.sourceRef === "app-stack")?.composeFile).toBeUndefined();
      expect(without.services[0].composeFile).toBeUndefined();
    });

    it("asks only for the compose class to plan, and the plan, its hash and the agent block hold no value", async () => {
      const m = make();
      const fleet = await m.source.discover();
      expect(m.port.calls.map((c) => c.classes)).toEqual([["service_compose"]]);
      const plan = planImport(fleet, { sourceKind: "coolify" });
      const extra = await m.source.agentPlan();
      const text = JSON.stringify([plan, extra]);
      expect(text).not.toContain("CANARY");
      // the labels, the Dockerfile, every env value and the settings were not even asked for
      expect(m.port.calls.flatMap((c) => c.refs).some((r) => r.startsWith("env:") || r.startsWith("scheduled_task:"))).toBe(false);
    });

    it("an app's Dockerfile and label text are only presence in the plan, never the text", async () => {
      const fleet = await make().source.discover();
      expect(JSON.stringify(fleet.apps.find((a) => a.sourceRef === "app-web"))).not.toContain("CANARY");
    });
  });

  describe("fetchSecrets: the env values of an app", () => {
    it("returns the values with the expanded shared reference, skips the preview twin, keeps the flags", async () => {
      const { source } = make();
      const r = await source.fetchSecrets("app-web");
      expect(r.values).toEqual({
        NODE_ENV: CANARY.nodeEnv,
        API_URL: CANARY.apiUrl, // literal: brace text is data
        TOKEN: CANARY.token,
        DATABASE_URL: `postgres://app:CANARY-pw@${CANARY.dbHost}:5432/${CANARY.dbName}`,
      });
      expect(r.unresolved).toEqual([]);
      expect(r.previewSkipped).toBe(1);
      expect(r.flags?.NODE_ENV).toEqual({ buildTime: true, runtime: true, literal: false, multiline: false });
    });

    it("reads every class an apply needs once, however many apps ask", async () => {
      const { source, port } = make();
      await Promise.all([source.fetchSecrets("app-web"), source.fetchSecrets("app-img"), source.fetchSecrets("app-site"), source.fetchServiceBundle("svc-analytics")]);
      const asked = port.calls.map((c) => c.classes[0]).sort();
      expect(asked).toEqual(["db_credentials", "env", "service_compose", "shared_env"]);
      expect(port.calls.every((c) => c.runId === "sess-1")).toBe(true);
    });

    it("a value that could not be opened holds back ONLY that variable (it comes back unresolved), the app next to it is whole", async () => {
      const opened = { ...OPENED };
      delete opened["env:ev1|value"];
      const { source } = make({ opened, codes: { "env:ev1|value": "bad_mac" } });
      const web = await source.fetchSecrets("app-web");
      expect(web.unresolved.map((u) => [u.key, u.reason])).toEqual([["NODE_ENV", "NO_VALUE"]]);
      expect(web.values.NODE_ENV).toBeUndefined();
      expect(web.values.DATABASE_URL).toBeDefined();
      const img = await source.fetchSecrets("app-img");
      expect(img.unresolved).toEqual([]);
      expect(img.values).toEqual({ REGION: CANARY.region, EMPTY: "" });
    });

    it("a shared reference that cannot be resolved stays an unresolved variable of its app only", async () => {
      const opened = { ...OPENED };
      delete opened["shared_env:sh1|value"];
      const web = await make({ opened }).source.fetchSecrets("app-web");
      expect(web.unresolved.map((u) => [u.key, u.reason])).toEqual([["DATABASE_URL", "SHARED_UNEXPANDED"]]);
    });

    it("without the consent every variable is unresolved: nothing is invented", async () => {
      const web = await make({ granted: null }).source.fetchSecrets("app-web");
      expect(web.values).toEqual({});
      expect(web.unresolved.length).toBeGreaterThan(0);
    });

    it("a source built without a secret store reads nothing sealed", async () => {
      const web = await make({ noStore: true }).source.fetchSecrets("app-web");
      expect(web.values).toEqual({});
    });
  });

  describe("services, Dockerfile, labels, engine config", () => {
    it("fetchServiceBundle carries the variables (the magic secrets too, the FQDN bookkeeping not) and the config files", async () => {
      const b = await make().source.fetchServiceBundle("svc-analytics");
      expect(b?.values).toEqual({ SERVICE_PASSWORD_PG: CANARY.svcPassword });
      expect(b?.files).toEqual([{ path: "conf.toml", content: CANARY.confFile }]);
    });

    it("fetchAppExtras carries the decoded labels; fetchDbConfigFile the engine config text", async () => {
      const { source } = make();
      const extras = await source.fetchAppExtras("app-web");
      expect(extras?.labels).toEqual([{ key: "traefik.enable", value: "CANARY" }]);
      expect(await source.fetchDbConfigFile("db-pg", "POSTGRES")).toBe(CANARY.confPg);
    });

    it("without consent nothing of this is carried (undefined / empty, like a token without the right)", async () => {
      const { source } = make({ granted: null });
      expect((await source.fetchAppExtras("app-web"))?.labels).toBeUndefined();
      expect(await source.fetchDbConfigFile("db-pg", "POSTGRES")).toBeUndefined();
      expect((await source.fetchServiceBundle("svc-analytics"))?.values).toEqual({});
    });
  });

  describe("readSettings: notifications, shared variables, tasks, tags, members, cleanup", () => {
    it("reads every section for the chosen team, with the values the consent covers", async () => {
      const raw = await make({ granted: [...T1, "notification"] }).source.readSettings();
      expect(raw.notifications).toMatchObject({ ok: true, items: [expect.objectContaining({ kind: "telegram", enabled: true, secretsReadable: true, config: { botToken: CANARY.telegramToken, chatId: "424242" } })] });
      expect(raw.sharedVariables).toMatchObject({ ok: true, items: expect.arrayContaining([expect.objectContaining({ scope: "team", key: "DB_HOST", value: CANARY.dbHost })]) });
      expect(raw.scheduledTasks).toMatchObject({ ok: true, items: expect.arrayContaining([expect.objectContaining({ name: "nightly", command: CANARY.taskCommand, frequency: "daily", resourceKind: "application", resourceRef: "app-web" })]) });
      expect(raw.tags).toMatchObject({ ok: true, items: [{ name: "prod", resources: expect.arrayContaining([{ kind: "application", ref: "app-web", name: "web" }, { kind: "database", ref: "db-pg", name: "web-db" }, { kind: "service", ref: "svc-analytics", name: "analytics" }]) }] });
      expect(raw.members).toEqual({ ok: true, items: [{ email: "ada@example.com", name: "Ada", role: "owner" }, { email: "lin@example.com", name: "Lin", role: "member" }] });
      expect(raw.serverSettings).toMatchObject({ ok: true, items: [expect.objectContaining({ serverRef: "srv-edge", frequency: "0 0 * * *", thresholdPct: 80, deleteVolumes: true })] });
      expect(raw.storages).toMatchObject({ ok: true, items: [expect.objectContaining({ ref: "s3-off", name: "offsite", bucket: "acme-backups" })] });
    });

    it("notification tokens are opt-in: without that class the channel is listed and its secrets are not readable", async () => {
      const raw = await make().source.readSettings(new Set(["notifications"]));
      expect(raw.notifications).toMatchObject({ ok: true, items: [expect.objectContaining({ kind: "telegram", secretsReadable: false, config: {} })] });
    });

    it("scheduled tasks need the consent: without it the section is refused (never half-read with empty commands)", async () => {
      const raw = await make({ granted: null }).source.readSettings(new Set(["scheduledTasks", "members"]));
      expect(raw.scheduledTasks).toEqual({ ok: false, reason: "forbidden" });
      expect(raw.members.ok).toBe(true); // what needs no secret is still read
    });

    it("a Coolify with no scheduled task is not refused for want of that consent (nothing to read): a move is not stopped for it", async () => {
      const port = fakePort({ granted: null, opened: OPENED });
      const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
      const read = secretsRead();
      read.sections.set("scheduled_tasks", []);
      const source = new AgentCoolifySource(new AgentCoolifyClient({ read: async () => read }, "srv-agent", { teamRef: "1" }), store);
      const raw = await source.readSettings(new Set(["scheduledTasks"]));
      expect(raw.scheduledTasks).toEqual({ ok: true, items: [] });
    });

    it("the S3 storages carry their opened key and secret when the consent covers them", async () => {
      const m = make({ granted: [...T1, "s3"], opened: { ...OPENED, "s3:s3-off|key": "AKIA-CANARY", "s3:s3-off|secret": "SECRET-CANARY" } });
      const raw = await m.source.readSettings(new Set(["storages"]));
      expect(raw.storages).toMatchObject({ ok: true, items: [expect.objectContaining({ ref: "s3-off", accessKey: "AKIA-CANARY", secretKey: "SECRET-CANARY" })] });
      // without the class they are not read
      const none = await make().source.readSettings(new Set(["storages"]));
      expect(JSON.stringify(none)).not.toMatch(/AKIA-CANARY|SECRET-CANARY/);
    });

    it("reads only the classes of the sections asked for", async () => {
      const m = make({ granted: [...T1, "notification"] });
      await m.source.readSettings(new Set(["members", "tags"]));
      expect(m.port.calls).toEqual([]);
      await m.source.readSettings(new Set(["sharedVariables"]));
      expect(m.port.calls.map((c) => c.classes)).toEqual([["shared_env"]]);
    });

    it("with several Coolify teams and none chosen the team sections are 'not exposed' and the team is unknown", async () => {
      const m = make({ teamRef: "99" });
      const raw = await m.source.readSettings(new Set(["members", "notifications"]));
      expect(raw.members).toEqual({ ok: false, reason: "not_exposed" });
      expect(raw.notifications).toEqual({ ok: false, reason: "not_exposed" });
      expect(await m.source.currentTeam()).toBeUndefined();
    });
  });

  describe("beginApply and finishApply: the consent belongs to the import", () => {
    it("refuses (403 consent_required) with no store, and with no consent standing for this run", async () => {
      await expect(make({ noStore: true }).source.beginApply()).rejects.toMatchObject({ response: { code: "consent_required" } });
      await expect(make({ granted: null }).source.beginApply()).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("starts from a fresh read: what the plan read is forgotten", async () => {
      const m = make();
      await m.source.discover();
      expect(m.port.calls).toHaveLength(1);
      await m.source.beginApply();
      await m.source.discover();
      expect(m.port.calls).toHaveLength(2); // read again
    });

    it("finishApply({ keepConsent }) forgets every value but leaves the consent standing for the next run of the session", async () => {
      const m = make();
      await m.source.fetchSecrets("app-web");
      await m.source.finishApply({ keepConsent: true });
      expect(m.port.finished).toEqual([]); // the grant of the session is not ended
      expect(m.store.get("env:ev1", "value")).toBeUndefined();
      expect(await m.store.consentedClasses()).toEqual([...T1]);
      await m.source.beginApply(); // the next run's apply still passes the consent check
    });

    it("the classes the apply and the settings import read are all offered by the consent card (the shared list)", () => {
      for (const c of [...APPLY_CLASSES, ...Object.values(SETTINGS_CLASSES).flat(), ...PUSH_CLASSES]) expect(COOLIFY_IMPORT_READ_CLASSES).toContain(c);
      for (const c of COOLIFY_IMPORT_READ_CLASSES) expect([...APPLY_CLASSES, ...Object.values(SETTINGS_CLASSES).flat(), ...PUSH_CLASSES]).toContain(c);
    });

    it("deployment history: the build logs are read only with the consent to read values, and a failed read says so", async () => {
      const read = () => {
        const r = secretsRead();
        const web = r.sections.get("applications")!.find((a) => a.uuid === "app-web")!;
        r.sections.set("deployments", [
          { id: 2, deployment_uuid: "dep-new", application_id: web.id, status: "finished", commit: "abcdef1", created_at: "2026-10-02T10:00:00Z", updated_at: "2026-10-02T10:01:00Z", logs_present: true },
          { id: 1, deployment_uuid: "dep-old", application_id: web.id, status: "failed", created_at: "2026-10-01T10:00:00Z", logs_present: true },
        ]);
        return r;
      };
      const run = async (granted: any, logs: (ids: readonly string[]) => Promise<Map<string, string | null>>) => {
        const asked: string[][] = [];
        const port = fakePort({ granted, opened: OPENED });
        const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
        const client = new AgentCoolifyClient({ read: async () => read(), readDeployLogs: async (_s, ids) => (asked.push([...ids]), logs(ids)) }, "srv-agent", { teamRef: "1" });
        return { asked, rows: await new AgentCoolifySource(client, store).fetchDeployHistory("app-web") };
      };
      const log = JSON.stringify([{ output: "Step 1/3 : FROM node:22", hidden: false }, { output: "internal helper", hidden: true }]);
      const ok = await run([...T1], async () => new Map<string, string | null>([["dep-new", log], ["dep-old", null]]));
      expect(ok.asked).toEqual([["dep-new", "dep-old"]]);
      expect(ok.rows.map((r) => [r.ref, r.log ?? null, r.logMissing ?? null])).toEqual([["dep-new", "Step 1/3 : FROM node:22", null], ["dep-old", null, "too_large"]]);
      const none = await run(null, async () => new Map());
      expect(none.asked).toEqual([]);
      expect(none.rows.every((r) => r.logMissing === "no_consent" && !r.log)).toBe(true);
      const failed = await run([...T1], async () => Promise.reject(new Error("agent gone")));
      expect(failed.rows.every((r) => r.logMissing === "unread")).toBe(true);
    });

    it("push-to-deploy: the webhook secret comes with the basic-auth class, the deploy key only with its own opt-in", async () => {
      const read = () => {
        const r = secretsRead();
        const web = r.sections.get("applications")!.find((a) => a.uuid === "app-web")!;
        web.manual_webhook_secret_github_present = true;
        web.private_key_id = 31;
        web.git_repository = "git@github.com:acme/web.git";
        r.sections.set("private_keys", [{ id: 31, uuid: "pk-git", name: "deploy", team_id: 1, is_git_related: true, private_key_present: true }]);
        return r;
      };
      const opened = { ...OPENED, "application:app-web|manual_webhook_secret_github": "CANARY-hook", "private_key:pk-git|private_key": "CANARY-KEY" };
      const run = async (granted: any[]) => {
        const port = fakePort({ granted, opened });
        const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
        const source = new AgentCoolifySource(new AgentCoolifyClient({ read: async () => read() }, "srv-agent", { teamRef: "1" }), store);
        return { port, got: await source.fetchPushCredentials("app-web") };
      };
      const without = await run([...T1, "basic_auth"]);
      expect(without.got).toEqual({ webhookSecret: "CANARY-hook" });
      expect(without.port.calls.some((c) => c.classes.includes("deploy_key"))).toBe(false);
      const withKey = await run([...T1, "basic_auth", "deploy_key"]);
      expect(withKey.got).toEqual({ webhookSecret: "CANARY-hook", deployKey: "CANARY-KEY" });
      expect(withKey.port.calls.find((c) => c.classes.includes("deploy_key"))?.refs).toEqual(["private_key:pk-git"]);
    });

    it("finishApply ends the consent of this run and forgets every value", async () => {
      const m = make();
      await m.source.fetchSecrets("app-web");
      await m.source.finishApply();
      expect(m.port.finished).toEqual([["srv-agent", "sess-1"]]);
      expect(m.store.get("env:ev1", "value")).toBeUndefined();
    });
  });

  it("the plan's agent block says which classes the owner's consent covers for this session, and nothing when there is none", async () => {
    expect((await make().source.agentPlan()).secretsConsent).toEqual({ classes: [...T1] });
    expect((await make({ granted: null }).source.agentPlan()).secretsConsent).toBeUndefined();
    expect((await make({ noStore: true }).source.agentPlan()).secretsConsent).toBeUndefined();
  });

  it("the source servers come from one cheap read, with the Coolify host marked", async () => {
    expect(await make().source.sourceServers()).toEqual([
      { ref: "srv-local", address: "host.docker.internal", controlPlane: true },
      { ref: "srv-edge", address: "198.51.100.7", controlPlane: false },
      { ref: "srv-build", address: "198.51.100.8", controlPlane: false },
    ]);
  });
});
