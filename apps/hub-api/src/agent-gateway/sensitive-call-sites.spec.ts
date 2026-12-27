/**
 * The dispatches that carry credentials say so themselves (`sensitive: true`) and never depend on the script detector; the ones that must always
 * be able to reach an old agent say `sensitive: false`. This reads the call sites' source so a refactor that drops a flag fails here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf8");
/** The text of the `sendCommand(` call that contains `anchor` (balanced parentheses). */
function callAround(file: string, anchor: string): string {
  const text = src(file);
  const at = text.indexOf(anchor);
  if (at < 0) throw new Error(`${file}: anchor not found: ${anchor}`);
  const start = text.lastIndexOf("sendCommand(", at);
  let depth = 0;
  for (let i = start + "sendCommand".length; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(start, i + 1);
  }
  throw new Error("unbalanced");
}

const MUST_BE_SENSITIVE: Array<[string, string, string]> = [
  ["database provisioning (the passwords)", "databases/databases.service.ts", "buildDatabaseRunScript({"],
  ["swarm join and rotate scripts (the tokens)", "clusters/swarm.service.ts", '"swarm", timeoutMs'],
  ["the S3 destination test (MC_HOST_*)", "destinations/destinations.service.ts", "buildDestinationTestScript("],
  ["the encryption check (the key)", "destinations/destinations.service.ts", "buildEncryptionCheckScript("],
  ["a database restore (storage credentials, key)", "backups/backup-runner.service.ts", 'db.serverId, command, "backup", timeoutMs'],
  ["a database backup, journaled or not", "backups/backup-runner.service.ts", "...(journaled ? { reqId, durable: true }"],
  ["the Cloudflare connector token", "tunnel/tunnel.service.ts", "buildTunnelSetupScript("],
  ["the TLS private keys written to acme.json", "cutover/cutover-cert.service.ts", "buildAcmeWriteScript("],
  ["the registry login test", "registries/registries.service.ts", '"deploy", 30_000'],
  ["the registry probe of the image updater", "applications/image-update.service.ts", "CMD_BASE_TIMEOUT_MS + CMD_PER_ITEM_TIMEOUT_MS * refs.length"],
  ["the swarm deploy, journaled or not", "clusters/swarm-deploy.service.ts", 'script, "swarm", timeoutMs, onChunk, undefined, {'],
  ["the swarm build", "clusters/swarm-deploy.service.ts", "buildBuildOnlyScript(buildSpec, deploymentId"],
  ["the deploy, journaled", "applications/applications.service.ts", "reqId: `dep-${dep.id}`"],
  ["the deploy, NOT journaled (an agent without the journal)", "applications/applications.service.ts", "no journal on this agent"],
  ["the rollback (app env, cached image)", "applications/applications.service.ts", "buildRunScript now contains a graceful stop"],
  ["the git compose render", "applications/applications.service.ts", "buildComposeGitRenderScript(spec)"],
  ["the prebuild, the build-server builds and the git head probe", "applications/applications.service.ts", "buildBuildOnlyScript(spec, \"prebuild\""],
  ["the git head probe", "applications/applications.service.ts", "gitRemoteHeadScript(spec, nonce)"],
];

describe("dispatches that carry secrets say so", () => {
  for (const [what, file, anchor] of MUST_BE_SENSITIVE) {
    it(`${what}: sensitive: true`, () => {
      const text = src(file);
      const at = text.indexOf(anchor);
      expect(at).toBeGreaterThan(-1);
      // the flag is in the call that holds the anchor, or (a comment-anchored site) within the same statement
      const call = anchor.startsWith("no journal") || anchor.includes("graceful stop") ? text.slice(Math.max(0, at - 220), at + 260) : callAround(file, anchor);
      expect(call).toMatch(/sensitive: true/);
    });
  }

  it("a restore that is followed across a restart is sensitive too: the flag is handed over and goes out with both of its dispatches", () => {
    expect(src("backups/backup-runner.service.ts")).toMatch(/this\.commands\.run\(\{[^;]*\}, command, timeoutMs, true\)/);
    const sends = src("backups/restore-commands.service.ts").match(/agentWs\.sendCommand\([^;]*;/g) ?? [];
    expect(sends).toHaveLength(2);
    for (const s of sends) expect(s).toMatch(/\{[^;]*\bsensitive\b[^;:]*[,}]/);
  });

  it("a compose start and restart are sensitive (they render the app's environment); a bare docker start/restart is explicitly not, so any agent can run it", () => {
    const text = src("applications/applications.service.ts");
    for (const [anchor, op] of [["a compose start renders", "app.start"], ["a compose restart renders", "app.restart"]] as const) {
      const at = text.indexOf(anchor);
      expect(at).toBeGreaterThan(-1);
      const around = text.slice(at, at + 700);
      // the compose branch says sensitive: true; the bare docker branch passes sensitive: false to the signed script
      expect(around).toMatch(/app\.source === "COMPOSE"\s*\?\s*await this\.agentWs\.sendCommand\([^;]*\{ sensitive: true \}\)/);
      expect(around).toMatch(new RegExp(`containerLifecycle\\(app, "${op.replace(".", "\\.")}", [^;]*\\{ sensitive: false \\}\\)`));
    }
    const helper = text.slice(text.indexOf("private containerLifecycle("), text.indexOf("\n  }\n", text.indexOf("private containerLifecycle(")));
    expect(helper).toMatch(/sendCommand\(app\.serverId, script, "deploy", timeoutMs, undefined, undefined, sendOpts\)/);
  });

  it("every swarm leave goes through the credential-free path (sensitive: false); no other swarm script does", () => {
    const text = src("clusters/swarm.service.ts");
    const leaves = text.match(/this\.\w+\([^()]*buildSwarmLeaveScript\(/g) ?? [];
    expect(leaves.length).toBeGreaterThan(0);
    for (const l of leaves) expect(l).toMatch(/^this\.runCredentialFree\(/);
    expect((text.match(/this\.runCredentialFree\(/g) ?? []).length).toBe(leaves.length);
    const from = text.indexOf("private runCredentialFree(");
    const body = text.slice(from, text.indexOf("\n  }\n", from));
    expect(body).toMatch(/sendCommand\([^;]*\{ sensitive: false \}\)/);
  });

  it("the updater's probe and refresh say sensitive: false, so an old agent can always be updated", () => {
    const text = src("update/stack-converge.service.ts");
    for (const anchor of ["buildProbeScript(project)", "buildRefreshScript(refresh)"]) {
      const call = callAround("update/stack-converge.service.ts", anchor);
      expect(call).toMatch(/sensitive: false/);
      expect(text).toContain(anchor);
    }
  });

  it("the agent's own self-update is not a command at all (an `agent_update` frame), so it can never be refused as sensitive", () => {
    const text = src("agent-gateway/agent-ws.server.ts");
    expect(text).toMatch(/type: "agent_update"/);
    const fn = text.slice(text.indexOf("async sendAgentUpdate("), text.indexOf("async sendAgentUpdate(") + 900);
    expect(fn).not.toMatch(/sensitive|sendCommand\(/);
  });
});
