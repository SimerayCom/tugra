#!/usr/bin/env node
// Drives the REAL guided Coolify move through the hub's REST API, the way the screen does (no seeded op, no hand-written import result).
// Plain Node >= 22, stdlib only. The lab user comes from $LAB_DIR/lab.env (the same login seed.mjs uses). It prints ids, states and fixed codes
// only: never a token, a credential or an env value.
//
//   run-driver.mjs prepare  --team T --read-server S --worker-server W --coolify-worker UUID [--coolify-host-name NAME] [--db-mode volume]
//        enable the read on S, connect through S's agent, map the Coolify team, link the Coolify worker to W (same machine), consent to the
//        sealed credential read, plan.  -> SESSION_ID= PLAN_HASH= ITEMS= DB_MODES=  (and a short summary of the plan on stderr)
//        --db-mode volume is the owner's "volume copy" of every PostgreSQL: the plan is made AGAIN with dbDataModes {<database item ref>: "volume"}
//        (it is part of the plan hash, so PLAN_HASH is the hash of THAT plan) and DB_MODES is the JSON the campaign must carry; a plan that refuses
//        the volume copy (a db.volume.* blocker) fails here, by name, so a "physical" run can never silently be a dump.
//   run-driver.mjs campaign --session S --plan-hash H --source UUID --kind in-place|other-server [--target ID] [--mode copy|takeover]
//        [--acme-email E] [--observe-minutes N] [--db-modes JSON]   create the campaign without starting it  -> CAMPAIGN_ID= RUN_ID=
//   run-driver.mjs start RUN                 start the run
//   run-driver.mjs drive RUN [--until STEP=STATUS[,STEP=STATUS...] | --until-run STATUS[,STATUS...]] [--approve] [--operate] [--timeout S]
//        poll; with --approve, approve every approval the run waits on (typed name, acks and data risk as the binding asks; never a
//        point-of-no-return approval unless --approve-ponr). Exits 0 when the condition holds, 1 on timeout or when the run reached a state that
//        can never satisfy it (the failing step and its code are printed). With --operate, a step that waits for an operator on the source host
//        gets its command (the real migrator installer line, minted by the hub) run here, on this host, which is the source host; the command
//        carries a live token, so it goes to `sh -c` and never to a log (its output is in $LAB_DIR/operate.<STEP>.log).
//   run-driver.mjs status RUN | events RUN | retry RUN STEP | reverse RUN | abort RUN | step RUN STEP
//   run-driver.mjs inplace RUN               the takeover a run carries (items, domains, checks): GET /coolify-inplace/run/:id
//   run-driver.mjs databases                 the Tugra databases of the lab team (id, name, engine, username, database) - NO password
//   run-driver.mjs db-creds ID               "username database sha256(password)" of a Tugra database, so a caller can compare without a secret
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";

const labDir = process.env.LAB_DIR || join(process.env.TMPDIR || "/tmp", "tugra-lab");
function loadEnvFile(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadEnvFile(join(labDir, "hub.env"));
loadEnvFile(join(labDir, "lab.env"));

const port = process.env.LAB_HUB_PORT || process.env.HUB_PORT || "3000";
const hub = process.env.LAB_HUB_LOCAL || `http://127.0.0.1:${port}`;
const EMAIL = process.env.USER_EMAIL || "lab@tugra.test";
const PASSWORD = process.env.USER_PASSWORD || "lab-password-0123456789";

let token = "";
let tokenAt = 0;
async function raw(method, path, body, auth = true) {
  const res = await fetch(`${hub}/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, json, text };
}
// The hub allows 10 logins a minute from one address, and a scenario runs the driver many times: one login is shared through a 0600 file in
// the lab directory for as long as it is fresh, instead of a new one per run.
const tokenFile = join(labDir, "driver.token.json");
async function login(fresh = false) {
  try {
    if (fresh) throw new Error("fresh");
    const c = JSON.parse(readFileSync(tokenFile, "utf8"));
    if (c?.token && Date.now() - c.at < 8 * 60_000) {
      token = c.token;
      tokenAt = c.at;
      return;
    }
  } catch {
    // no shared login yet
  }
  const r = await raw("POST", "/auth/login", { email: EMAIL, password: PASSWORD }, false);
  if (r.status !== 200 || !r.json?.tokens?.accessToken) throw new Error(`login failed: HTTP ${r.status}`);
  token = r.json.tokens.accessToken;
  tokenAt = Date.now();
  try {
    writeFileSync(tokenFile, JSON.stringify({ token, at: tokenAt }), { mode: 0o600 });
  } catch {
    // the next run logs in again
  }
}
/** An API call as the lab user; the JWT lives about 15 minutes, so it is renewed every 8. Fails with the HTTP status and a short, secret-free body. */
async function api(method, path, body, ok = [200, 201, 202]) {
  if (!token || Date.now() - tokenAt > 8 * 60_000) await login();
  let r = await raw(method, path, body);
  if (r.status === 401) {
    // a shared login a restarted hub no longer takes: log in again, once
    await login(true);
    r = await raw(method, path, body);
  }
  if (!ok.includes(r.status)) throw new Error(`${method} ${path}: HTTP ${r.status} ${safe(r.text)}`);
  return r.json;
}
/** A response body can echo a request: keep only a code and a short message, never more than 240 characters. */
function safe(text) {
  try {
    const j = JSON.parse(text);
    return JSON.stringify({ code: j.code ?? j.error, message: String(j.message ?? "").slice(0, 160) });
  } catch {
    return String(text).replace(/\s+/g, " ").slice(0, 160);
  }
}

const argv = process.argv.slice(2);
const cmd = argv.shift();
function flags(spec) {
  const out = { ...spec };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { rest.push(a); continue; }
    const k = a.slice(2);
    if (!(k in spec)) throw new Error(`unknown flag ${a}`);
    out[k] = typeof spec[k] === "boolean" ? true : argv[++i];
  }
  out._ = rest;
  return out;
}
const kv = (k, v) => console.log(`${k}=${v}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (v) => createHash("sha256").update(String(v)).digest("hex");

/** {<itemRef>: "volume"} for every PostgreSQL database item of a plan: the owner's per-database "volume copy". Pure. */
function volumeModes(items) {
  return Object.fromEntries(items.filter((i) => i.kind === "database" && i.proposed?.engine === "POSTGRES").map((i) => [i.itemRef, "volume"]));
}

function stepOf(run, key) { return run.steps.find((s) => s.key === key); }

/** What the run is doing, one line: no secret, only keys, statuses and fixed codes. */
function line(run) {
  const cur = run.currentStep ? stepOf(run, run.currentStep) : null;
  return `run ${run.status} step=${run.currentStep ?? "-"}${cur ? `/${cur.status}` : ""}${cur?.lastError ? ` error=${cur.lastError}` : ""} next=${run.nextAction?.kind ?? "-"}${run.nextAction?.code ? `:${run.nextAction.code}` : ""}`;
}

function typedName(kind, run) {
  const server = run.targetServerName ?? "";
  switch (kind) {
    case "none": return undefined;
    case "run-id": return run.id;
    case "target-server": return server;
    case "source-host": return run.sourceHost ?? "";
    case "target-server+source-host": return `${server} ${run.sourceHost ?? ""}`;
    default: return server; // a multi-host run: the lab has one target
  }
}

async function approve(run, opts) {
  const na = run.nextAction;
  const b = na?.approval;
  if (!b) return false;
  if (b.ponr && !opts.ponr) throw new Error(`the run waits for the point-of-no-return approval at ${na.stepKey}: pass --approve-ponr to give it`);
  const body = { boundHash: b.inputHash, acks: b.requiredAcks ?? [] };
  const name = typedName(b.confirm, run);
  if (name !== undefined) body.confirmName = name;
  if (b.requiresDataRisk) body.acceptDataRisk = true;
  await api("POST", `/migration-runs/${run.id}/steps/${na.stepKey}/approve`, body);
  console.error(`[driver] approved ${na.stepKey}${b.ponr ? " (point of no return)" : ""}`);
  return true;
}

async function drive(id, f) {
  const deadline = Date.now() + Number(f.timeout) * 1000;
  const wantSteps = (f.until || "").split(",").filter(Boolean).map((x) => x.split("="));
  const wantRun = (f["until-run"] || "").split(",").filter(Boolean);
  let last = "";
  const operated = new Set();
  for (;;) {
    const run = await api("GET", `/migration-runs/${id}`);
    const l = line(run);
    if (l !== last) { console.error(`[driver] ${l}`); last = l; }
    if (wantSteps.length && wantSteps.every(([k, s]) => stepOf(run, k)?.status === s)) return run;
    if (wantRun.includes(run.status)) return run;
    if (["COMPLETED", "ABORTED", "ROLLED_BACK", "REVERSED", "DRY_RUN_DONE"].includes(run.status) && !wantRun.includes(run.status)) {
      if (!(wantSteps.length && wantSteps.every(([k, s]) => stepOf(run, k)?.status === s))) throw new Error(`the run ended ${run.status} before the condition held`);
    }
    if (f.operate && run.nextAction?.kind === "operator" && run.nextAction.offersCommand) {
      const key = run.nextAction.stepKey;
      const att = `${key}:${stepOf(run, key)?.attempt}`;
      if (!operated.has(att)) {
        operated.add(att);
        const r = await api("POST", `/migration-runs/${id}/steps/${key}/command`, { reissue: false });
        const log = join(labDir, `operate.${key}.log`);
        const out = openSync(log, "w");
        const res = spawnSync("sh", ["-c", r.command], { stdio: ["ignore", out, out], env: process.env, timeout: 3_600_000 });
        closeSync(out);
        console.error(`[driver] ran the ${key} source-host command: exit ${res.status}`);
        if (res.status !== 0) throw new Error(`the ${key} source-host command failed (see operate.${key}.log)`);
        await sleep(2000);
        continue;
      }
    }
    if (f.approve && run.nextAction?.kind === "approval") {
      try { if (await approve(run, { ponr: f["approve-ponr"] })) { await sleep(1500); continue; } } catch (e) {
        // a stale binding is normal while the hub recomputes it: look again
        if (!/approval-stale|409/.test(e.message)) throw e;
      }
    }
    if (run.status === "FAILED" && !f["keep-going"]) {
      const bad = run.steps.find((s) => s.status === "FAILED");
      const settle = wantSteps.some(([k, s]) => bad && bad.key === k && s === "FAILED");
      if (!settle) throw new Error(`the run FAILED at ${bad?.key ?? "?"} with ${bad?.lastError ?? "?"} ${bad?.lastErrorParams ? JSON.stringify(bad.lastErrorParams).slice(0, 200) : ""}`);
    }
    if (Date.now() > deadline) throw new Error(`timed out after ${f.timeout}s: ${l}`);
    await sleep(3000);
  }
}

async function main() {
  switch (cmd) {
    case "prepare": {
      const f = flags({ team: "", "read-server": "", "worker-server": "", "coolify-worker": "", "coolify-host-name": "", hours: "2", "db-mode": "" });
      if (f["db-mode"] && f["db-mode"] !== "volume") throw new Error(`--db-mode takes volume, not ${f["db-mode"]}`);
      await api("POST", `/coolify-takeover/servers/${f["read-server"]}/enable`, { confirm: true });
      const conn = await api("POST", "/import/connect-agent", { sourceKind: "coolify", teamId: f.team, serverId: f["read-server"] });
      const sessionId = conn.sessionId;
      const teams = conn.teams ?? [];
      if (teams.length > 0) await api("PUT", `/import/sessions/${sessionId}/team-map`, { teams: teams.map((t) => ({ sourceTeamRef: t.ref, teamId: f.team })) });
      // the owner's own answer that the Coolify worker row IS the machine of this Tugra server (the machines are two docker daemons, the lab has no ssh host keys to compare)
      await api("PUT", `/import/sessions/${sessionId}/host-link`, { coolifyServerUuid: f["coolify-worker"], serverId: f["worker-server"] });
      const srv = await api("GET", `/servers/${f["read-server"]}`);
      const hostName = f["coolify-host-name"] || srv.name || srv.server?.name;
      await api("POST", "/coolify-takeover/secrets/grants", { serverId: f["read-server"], confirm: hostName, hours: Number(f.hours), importSessionId: sessionId });
      let plan = await api("POST", "/import/plan", { sourceKind: "coolify", sessionId });
      const dbDataModes = f["db-mode"] ? volumeModes(plan.items ?? []) : {};
      if (f["db-mode"]) {
        if (Object.keys(dbDataModes).length === 0) throw new Error("--db-mode volume: the plan holds no PostgreSQL database to copy by volume");
        plan = await api("POST", "/import/plan", { sourceKind: "coolify", sessionId, dbDataModes });
        const refused = (plan.items ?? []).flatMap((i) => (i.risks ?? []).filter((r) => String(r.code).startsWith("db.volume.") && r.level === "blocker").map((r) => `${r.code} ${i.itemRef}`));
        if (refused.length) throw new Error(`the plan refuses the volume copy: ${refused.join(", ")}`);
        const lanes = (plan.items ?? []).filter((i) => i.kind === "database" && i.proposed?.engine === "POSTGRES" && i.proposed?.dataMode !== "volume");
        if (lanes.length) throw new Error(`a PostgreSQL stayed on the dump lane: ${lanes.map((i) => i.itemRef).join(", ")}`);
      }
      const items = plan.items ?? [];
      kv("SESSION_ID", sessionId);
      kv("PLAN_HASH", plan.planHash);
      kv("DB_MODES", Object.keys(dbDataModes).length ? JSON.stringify(dbDataModes) : "");
      kv("ITEMS", items.map((i) => `${i.kind}:${i.itemRef ?? i.ref ?? i.name}`).join(","));
      console.error(`[driver] plan: ${items.length} items, blockers ${(plan.blockers ?? []).length}, warnings ${(plan.warnings ?? []).length}`);
      for (const b of plan.blockers ?? []) console.error(`[driver] BLOCKER ${typeof b === "string" ? b : (b.code ?? "?")} ${b.itemRef ?? ""}`);
      break;
    }
    case "campaign": {
      const f = flags({ session: "", "plan-hash": "", source: "", kind: "in-place", target: "", mode: "takeover", "acme-email": "lab@tugra.test", "observe-minutes": "1", options: "", "db-modes": "", label: `lab-${Date.now()}` });
      const placement = { sourceServerRef: f.source, kind: f.kind, ...(f.target ? { targetServerId: f.target } : {}) };
      const made = await api("POST", "/migration-campaigns", {
        sessionId: f.session, sourceKind: "coolify", planHash: f["plan-hash"], placements: [placement], confirm: 1, start: false, label: f.label, mode: f.mode,
        ...(f["db-modes"] ? { dbDataModes: JSON.parse(f["db-modes"]) } : {}),
        options: { observeMinutes: Number(f["observe-minutes"]), ...(f.options ? JSON.parse(f.options) : {}) }, inputs: { acmeEmail: f["acme-email"] },
      });
      kv("CAMPAIGN_ID", made.id);
      kv("RUN_ID", (made.runIds ?? [])[0] ?? "");
      break;
    }
    case "placement": {
      const f = flags({ session: "", "plan-hash": "" });
      console.log(JSON.stringify(await api("GET", `/migration-campaigns/placement?sessionId=${f.session}&planHash=${f["plan-hash"]}`), null, 1));
      break;
    }
    case "start": console.log(line(await api("POST", `/migration-runs/${argv[0]}/start`, {}))); break;
    case "drive": {
      const id = argv.shift();
      const f = flags({ until: "", "until-run": "", approve: false, operate: false, "approve-ponr": false, "keep-going": false, timeout: "900" });
      try {
        const run = await drive(id, f);
        console.log(line(run));
      } catch (e) {
        console.error(`[driver] ${e.message}`);
        process.exit(1);
      }
      break;
    }
    case "status": console.log(line(await api("GET", `/migration-runs/${argv[0]}`))); break;
    case "step": {
      const run = await api("GET", `/migration-runs/${argv[0]}`);
      const s = stepOf(run, argv[1]);
      console.log(`${s?.status ?? "MISSING"} ${s?.lastError ?? "-"} attempt=${s?.attempt ?? "-"}`);
      break;
    }
    case "events": {
      let after = 0;
      for (;;) {
        const p = await api("GET", `/migration-runs/${argv[0]}/events?afterSeq=${after}&limit=500`);
        for (const e of p.events) console.log(`${e.seq} ${e.level} ${e.stepKey ?? "-"} ${e.code}${e.params ? ` ${JSON.stringify(e.params).slice(0, 240)}` : ""}`);
        if (!p.hasMore) break;
        after = p.lastSeq;
      }
      break;
    }
    case "retry": console.log(line(await api("POST", `/migration-runs/${argv[0]}/steps/${argv[1]}/retry`, {}))); break;
    case "reverse": console.log(line(await api("POST", `/migration-runs/${argv[0]}/reverse`, { confirmName: argv[0], acknowledgeDataLoss: true }))); break;
    case "abort": console.log(line(await api("POST", `/migration-runs/${argv[0]}/abort`, { confirmName: argv[0] }))); break;
    case "giveback": {
      // the one click back to Coolify: the guided run's own reverse when it takes one, else the takeover's give-back (a completed run)
      const run = await api("GET", `/migration-runs/${argv[0]}`);
      try {
        console.log(line(await api("POST", `/migration-runs/${argv[0]}/reverse`, { confirmName: argv[0], acknowledgeDataLoss: true })));
        for (let i = 0; i < 100; i++) {
          const now = await api("GET", `/migration-runs/${argv[0]}`);
          if (["REVERSED", "ABORTED", "ROLLED_BACK", "COMPLETED"].includes(now.status) && now.status !== "COMPLETED") break;
          await sleep(3000);
        }
      } catch (e) {
        console.error(`[driver] reverse refused (${e.message.slice(0, 120)}): giving the takeover back directly`);
        const t = await api("GET", `/coolify-inplace/run/${argv[0]}`);
        await api("POST", `/coolify-inplace/${t.id}/give-back`, { confirm: run.targetServerName });
      }
      break;
    }
    case "inplace": console.log(JSON.stringify(await api("GET", `/coolify-inplace/run/${argv[0]}`))); break;
    case "databases": {
      const teamId = argv[0];
      const list = await api("GET", `/databases${teamId ? `?teamId=${teamId}` : ""}`);
      for (const d of Array.isArray(list) ? list : (list.items ?? list.data ?? list.databases ?? [])) console.log(`${d.id} ${d.name} ${d.engine} ${d.username ?? "-"} ${d.database ?? "-"}`);
      break;
    }
    case "db-creds": {
      const d = await api("GET", `/databases/${argv[0]}`);
      if (d.password === undefined) throw new Error("the database view carries no password field");
      console.log(`${d.username ?? "-"} ${d.database ?? "-"} ${d.password ? sha(d.password).slice(0, 16) : "-"}`);
      break;
    }
    default:
      throw new Error("usage: run-driver.mjs prepare|campaign|placement|start|drive|status|step|events|retry|reverse|giveback|abort|inplace|databases|db-creds");
  }
}

main().catch((e) => { console.error(`run-driver: ${e.message}`); process.exit(1); });
