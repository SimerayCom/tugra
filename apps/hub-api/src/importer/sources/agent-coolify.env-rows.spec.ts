import { HttpException } from "@nestjs/common";
import type { AgentRead, Row } from "../../coolify-takeover/coolify-agent-read";
import { buildAgentView } from "./agent-coolify.mapper";
import { AgentCoolifyClient } from "./agent-coolify.client";
import { AgentCoolifySource } from "./agent-coolify.source";
import { AgentSecretStore } from "./agent-secrets";
import { secretsRead } from "../__fixtures__/agent-secrets.fixture";
import { fakePort } from "../__fixtures__/agent-secrets-port";

/**
 * Coolify's clone copies a variable's uuid, so one uuid can name rows of several apps. A value is named by its row id AND its owner, and
 * no app is ever given a value that belongs to another one.
 */
const T = "App\\Models\\";
const env = (id: number, uuid: string, key: string, ownerType: string, ownerId: number): Row => ({
  id, uuid, key, is_preview: false, is_buildtime: false, is_runtime: true, is_literal: true, is_multiline: false, is_shown_once: false, resourceable_type: `${T}${ownerType}`, resourceable_id: ownerId, value_present: true,
});
const shared = (id: number, uuid: string, key: string, type: string, scope: Partial<Record<"team_id" | "project_id" | "environment_id", number>>): Row => ({
  id, uuid, key, type, team_id: null, project_id: null, environment_id: null, is_multiline: false, is_literal: true, is_shown_once: false, value_present: true, ...scope,
});

/** app-web is application 7 and app-img is 8; both hold DATABASE_URL and REDIS_URL under the SAME uuids (a clone), and NAME under its own. */
function cloneRead(extra: { sharedDup?: boolean } = {}): AgentRead {
  const read = secretsRead();
  read.sections.set("env_vars", [
    env(21, "same-db", "DATABASE_URL", "Application", 7),
    env(22, "same-db", "DATABASE_URL", "Application", 8),
    env(23, "same-redis", "REDIS_URL", "Application", 7),
    env(24, "same-redis", "REDIS_URL", "Application", 8),
    env(25, "web-only", "NAME", "Application", 7),
    env(26, "svc-own", "SERVICE_X", "Service", 5),
  ]);
  if (extra.sharedDup) {
    read.sections.set("shared_vars", [shared(31, "sh-same", "DB_HOST", "team", { team_id: 1 }), shared(32, "sh-same", "DB_HOST", "team", { team_id: 2 })]);
  }
  return read;
}

const WEB = "postgres://web-db/own";
const IMG = "postgres://img-db/own";
const ROW_VALUES: Record<string, string> = {
  "env_row:21-application-7|value": WEB,
  "env_row:22-application-8|value": IMG,
  "env_row:23-application-7|value": "redis://web-redis",
  "env_row:24-application-8|value": "redis://img-redis",
  "env_row:25-application-7|value": "web",
  "env_row:26-service-5|value": "svc",
};

describe("variables named by their row and their owner", () => {
  describe("the view", () => {
    it("asks for each row by id and owner: two apps that share a uuid are two different refs, and the uuid is never asked", () => {
      const refs = buildAgentView(cloneRead(), "srv", { envRowRefs: true }).secretRefs().env ?? [];
      expect(refs.sort()).toEqual(["env_row:21-application-7", "env_row:22-application-8", "env_row:23-application-7", "env_row:24-application-8", "env_row:25-application-7", "env_row:26-service-5"]);
      expect(refs.some((r) => r.startsWith("env:"))).toBe(false);
    });

    it("gives each app the value of its OWN row", () => {
      const v = buildAgentView(cloneRead(), "srv", { envRowRefs: true });
      const overlay = { get: (ref: string, field: string) => ROW_VALUES[`${ref}|${field}`] };
      const web = v.route("/applications/app-web/envs", overlay, true) as any[];
      const img = v.route("/applications/app-img/envs", overlay, true) as any[];
      expect(web.map((e) => [e.key, e.value])).toEqual([["DATABASE_URL", WEB], ["REDIS_URL", "redis://web-redis"], ["NAME", "web"]]);
      expect(img.map((e) => [e.key, e.value])).toEqual([["DATABASE_URL", IMG], ["REDIS_URL", "redis://img-redis"]]);
    });

    it("never takes a value from another owner's ref, even when the uuid-keyed answer exists", () => {
      const v = buildAgentView(cloneRead(), "srv", { envRowRefs: true });
      const overlay = { get: (ref: string, field: string) => (ref === "env:same-db" && field === "value" ? "FOREIGN" : ROW_VALUES[`${ref}|${field}`]) };
      const web = v.route("/applications/app-web/envs", overlay, true) as any[];
      expect(web.find((e) => e.key === "DATABASE_URL").value).toBe(WEB);
    });

    it("names a service's variable by its service owner", () => {
      const v = buildAgentView(cloneRead(), "srv", { envRowRefs: true });
      const overlay = { get: (ref: string, field: string) => ROW_VALUES[`${ref}|${field}`] };
      const svc = v.route("/services/svc-analytics/envs", overlay, true) as any[];
      expect(svc.map((e) => [e.key, e.value])).toEqual([["SERVICE_X", "svc"]]);
    });

    it("names a shared variable by its row and its scope", () => {
      const v = buildAgentView(secretsRead(), "srv", { envRowRefs: true, teamRef: "1" });
      expect((v.secretRefs().shared_env ?? []).sort()).toEqual(["shared_env_row:1-team-1", "shared_env_row:2-environment-10", "shared_env_row:3-project-1", "shared_env_row:4-team-2"]);
    });

    it("an agent without the row refs still asks by uuid when no uuid is shared (nothing changes for a clean Coolify)", () => {
      const v = buildAgentView(secretsRead(), "srv", {});
      expect(v.envRefsAmbiguous()).toBe(false);
      expect(v.secretRefs().env).toContain("env:ev1");
      expect(v.secretRefs().shared_env).toContain("shared_env:sh1");
    });

    it("sees a shared uuid among the rows it would ask for, and never asks for those by uuid", () => {
      const v = buildAgentView(cloneRead(), "srv", {});
      expect(v.envRefsAmbiguous()).toBe(true);
      expect(v.secretRefs().env).toEqual(["env:web-only", "env:svc-own"]);
      // a preview twin that shares a uuid with a live row counts too (a lookup by uuid would return both)
      const read = secretsRead();
      read.sections.set("env_vars", [env(1, "u", "A", "Application", 7), { ...env(2, "u", "A", "Application", 8), is_preview: true }]);
      expect(buildAgentView(read, "srv", {}).envRefsAmbiguous()).toBe(true);
    });

    it("sees a shared variable uuid that two rows hold", () => {
      const read = secretsRead();
      read.sections.set("shared_vars", [shared(31, "sh-same", "DB_HOST", "team", { team_id: 1 }), shared(32, "sh-same", "DB_HOST", "team", { team_id: 2 })]);
      const v = buildAgentView(read, "srv", { teamRef: "1" });
      expect(v.envRefsAmbiguous()).toBe(true);
      expect(v.secretRefs().shared_env).toEqual([]);
      expect(buildAgentView(read, "srv", { teamRef: "1", envRowRefs: true }).secretRefs().shared_env).toEqual(["shared_env_row:31-team-1", "shared_env_row:32-team-2"]);
    });

    it("a variable table that was read only in part cannot rule out a shared uuid: by uuid it is refused, by row it is not", () => {
      const read = secretsRead();
      read.truncated = ["env_vars"];
      expect(buildAgentView(read, "srv", {}).envRefsAmbiguous()).toBe(true);
      expect(buildAgentView(read, "srv", { envRowRefs: true }).envRefsAmbiguous()).toBe(false);
      const shared = secretsRead();
      shared.truncated = ["shared_vars"];
      expect(buildAgentView(shared, "srv", {}).envRefsAmbiguous()).toBe(true);
    });

    it("a uuid shared only by rows nobody would ask for (no value, preview) does not make the read ambiguous", () => {
      const read = secretsRead();
      read.sections.set("env_vars", [
        { ...env(1, "u", "A", "Application", 7), value_present: false },
        { ...env(2, "u", "A", "Application", 8), value_present: false },
        { ...env(3, "p", "B", "Application", 7), is_preview: true },
        { ...env(4, "p", "B", "Application", 8), is_preview: true },
      ]);
      expect(buildAgentView(read, "srv", {}).envRefsAmbiguous()).toBe(false);
    });
  });

  describe("the source", () => {
    function make(o: { rowRefs: boolean; sharedDup?: boolean }) {
      const port = fakePort({ opened: ROW_VALUES });
      const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
      const client = new AgentCoolifyClient({ read: async () => cloneRead({ sharedDup: o.sharedDup }), supportsEnvRowRefs: () => o.rowRefs }, "srv-agent", { teamRef: "1" });
      return { port, source: new AgentCoolifySource(client, store) };
    }

    it("an agent that knows the row refs: two apps sharing every uuid each get their own values", async () => {
      const { source, port } = make({ rowRefs: true });
      const web = await source.fetchSecrets("app-web");
      const img = await source.fetchSecrets("app-img");
      expect(web.values).toEqual({ DATABASE_URL: WEB, REDIS_URL: "redis://web-redis", NAME: "web" });
      expect(img.values).toEqual({ DATABASE_URL: IMG, REDIS_URL: "redis://img-redis" });
      expect(port.calls.flatMap((c) => c.refs).filter((r) => r.startsWith("env"))).toEqual(expect.arrayContaining(["env_row:21-application-7", "env_row:22-application-8"]));
      expect(port.calls.flatMap((c) => c.refs).some((r) => r.startsWith("env:"))).toBe(false);
    });

    it("an agent without them is refused for the variables when the inventory shows a shared uuid: a named code, nothing asked, no guess", async () => {
      const { source, port } = make({ rowRefs: false });
      const e = await source.fetchSecrets("app-web").catch((x) => x);
      expect(e).toBeInstanceOf(HttpException);
      expect((e as HttpException).getStatus()).toBe(409);
      expect((e as HttpException).getResponse()).toMatchObject({ code: "env_agent_update_required" });
      expect(String((e as HttpException).message)).toMatch(/update the agent on the Coolify (host|server)/i);
      expect(port.calls).toEqual([]);
    });

    it("the apply is refused before it starts (nothing is created)", async () => {
      const { source, port } = make({ rowRefs: false });
      await expect(source.beginApply()).rejects.toMatchObject({ response: { code: "env_agent_update_required" } });
      expect(port.calls).toEqual([]);
    });

    it("the shared variables are refused the same way", async () => {
      const { source, port } = make({ rowRefs: false, sharedDup: true });
      await expect(source.readSettings(new Set(["sharedVariables"]))).rejects.toMatchObject({ response: { code: "env_agent_update_required" } });
      expect(port.calls).toEqual([]);
    });

    it("an agent without them is still used when no uuid is shared (nothing changes for a clean Coolify)", async () => {
      const port = fakePort({ opened: { "env:ev1|value": "n", "env:ev2|value": "a", "env:ev4|value": "t", "env:ev7|value": "plain" } });
      const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
      const client = new AgentCoolifyClient({ read: async () => secretsRead(), supportsEnvRowRefs: () => false }, "srv-agent", { teamRef: "1" });
      const web = await new AgentCoolifySource(client, store).fetchSecrets("app-web");
      expect(web.values.NODE_ENV).toBe("n");
      expect(port.calls.flatMap((c) => c.refs)).toContain("env:ev1");
    });

    it("a port that cannot say what the agent knows is treated as an agent that does not know the row refs", async () => {
      const port = fakePort({ opened: ROW_VALUES });
      const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
      const client = new AgentCoolifyClient({ read: async () => cloneRead() }, "srv-agent", { teamRef: "1" });
      await expect(new AgentCoolifySource(client, store).fetchSecrets("app-web")).rejects.toMatchObject({ response: { code: "env_agent_update_required" } });
    });
  });
});
