#!/usr/bin/env node
// The fidelity manifest of the in-place and copy scenarios (L17, L18): what a container looked like before the move and after it.
//
//   manifest-diff.mjs capture [--docker "docker"] <container>...   stdout: the manifest JSON (no secret value: env values are hashed)
//   manifest-diff.mjs diff <before.json> <after.json> [--map src=dst ...] [--strict] [--strict-host]
//
// The rule being tested: a move keeps EVERYTHING identical unless the owner chose otherwise. The diff has two classes:
//   CRITICAL  the move must not change it: the image (id and registry digests), the database credentials (names of the env keys that
//             differ, never a value), the PASSWORD an engine carries on its command line (compared as a hash of the value the server
//             really starts with, however it is spelled: a literal, or `"$REDIS_PASSWORD"` read from the env), the published host ports
//             and the shape (user, password, port, path, query) of every connection URL in an app's env.
//   TRACKED   a named, known difference of how the product starts a container (the name, the restart policy, the healthcheck, the
//             limits, the labels, the network and its aliases, the mounts, the host name inside a connection URL, the byte shape of the
//             command line and of the env var that mirrors the carried password, the separate MariaDB/MySQL root password). It is
//             printed as a FINDING and does not fail the scenario unless --strict (every TRACKED line but the container's own name
//             fails) or --strict-host (only the host name).
// An env VALUE never leaves this process: it is hashed (sha256, 12 hex) and a line only ever names the key.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = (v) => createHash("sha256").update(String(v)).digest("hex").slice(0, 12);
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** Env keys that carry a database identity: a difference is CRITICAL. */
export const CRITICAL_ENV = /^(POSTGRES_(USER|PASSWORD|DB)|MARIADB_(USER|PASSWORD|ROOT_PASSWORD|DATABASE)|MYSQL_(USER|PASSWORD|ROOT_PASSWORD|DATABASE)|REDIS_PASSWORD|MONGO_INITDB_.*)$/;
/** The env var an engine's launcher reads to build its command line (Coolify's Redis: `--requirepass "$REDIS_PASSWORD"`). Tugra puts the literal on the command line and sets no such var. */
export const CARRY_MIRROR_ENV = /^(REDIS|KEYDB|DRAGONFLY)_PASSWORD$/;
/** The superuser password a MariaDB/MySQL container is created with: Tugra uses one password for the user and root (the importer says so). A TRACKED difference, not a silent one. */
export const ROOT_ENV = /^(MARIADB|MYSQL)_ROOT_PASSWORD$/;

/** The part of a connection URL that is not the host, hashed, and the host itself (a name, not a secret). */
export function urlShape(v) {
  try {
    const u = new URL(v);
    return { host: u.hostname, shape: sha(`${u.protocol}${u.username}:${u.password}@${u.port}${u.pathname}${u.search}`) };
  } catch {
    return null;
  }
}

/**
 * The password an engine is started with on its COMMAND LINE (`--requirepass X`), or null when it has none there. The value is what the
 * server really gets: a literal token, or a `$VAR` / `${VAR}` that a `sh -c` script expands from the container's own env. Pure; the value
 * never leaves this function except as the caller's hash.
 */
export function carriedPassword(cmd, env) {
  const toks = Array.isArray(cmd) ? cmd.map(String) : [];
  const expand = (v) => {
    const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(v);
    return m ? (env[m[1]] ?? null) : v;
  };
  for (let i = 0; i < toks.length; i++) {
    if (toks[i] === "--requirepass") return toks[i + 1] === undefined ? null : toks[i + 1];
    const m = /--requirepass(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(toks[i]);
    if (m) return expand(m[1] ?? m[2] ?? m[3]);
  }
  return null;
}

/** One container, normalised from `docker inspect` JSON plus its image's `RepoDigests`. Pure: the selftest feeds it a recorded inspect. */
export function normalise(insp, image) {
  const c = insp.Config ?? {};
  const h = insp.HostConfig ?? {};
  const env = {};
  const rawEnv = {};
  const urls = {};
  for (const kv of c.Env ?? []) {
    const i = kv.indexOf("=");
    const k = i < 0 ? kv : kv.slice(0, i);
    const v = i < 0 ? "" : kv.slice(i + 1);
    env[k] = sha(v);
    rawEnv[k] = v;
    if (URL_RE.test(v)) {
      const s = urlShape(v);
      if (s) urls[k] = s;
    }
  }
  const nets = {};
  for (const [n, v] of Object.entries(insp.NetworkSettings?.Networks ?? {})) nets[n] = [...new Set(v.Aliases ?? [])].filter((a) => !/^[0-9a-f]{12}$/.test(a)).sort();
  const ports = {};
  for (const [p, b] of Object.entries(h.PortBindings ?? {})) ports[p] = (b ?? []).map((x) => x.HostPort).sort();
  const carried = carriedPassword(c.Cmd, rawEnv);
  return {
    name: (insp.Name ?? "").replace(/^\//, ""),
    image: c.Image ?? "",
    imageId: insp.Image ?? "",
    repoDigests: [...(image?.RepoDigests ?? [])].sort(),
    env,
    urls,
    entrypoint: sha(JSON.stringify(c.Entrypoint ?? null)),
    cmd: sha(JSON.stringify(c.Cmd ?? null)),
    carried: carried === null ? null : sha(carried),
    user: c.User ?? "",
    restart: h.RestartPolicy?.Name || "no",
    health: c.Healthcheck ? { test: (c.Healthcheck.Test ?? []).join(" "), interval: c.Healthcheck.Interval ?? 0, timeout: c.Healthcheck.Timeout ?? 0, retries: c.Healthcheck.Retries ?? 0, start: c.Healthcheck.StartPeriod ?? 0 } : null,
    memory: h.Memory ?? 0,
    nanoCpus: h.NanoCpus ?? 0,
    labels: Object.fromEntries(Object.entries(c.Labels ?? {}).filter(([k]) => !k.startsWith("com.docker.compose")).sort(([a], [b]) => a.localeCompare(b))),
    mounts: (insp.Mounts ?? []).map((m) => ({ type: m.Type, name: m.Name ?? "", source: m.Type === "bind" ? m.Source : "", dest: m.Destination, rw: m.RW })).sort((a, b) => a.dest.localeCompare(b.dest)),
    networks: nets,
    ports,
  };
}

/**
 * before/after to lines. `pairs` maps a before name to its after name (the moved container is named differently). Returns
 * { critical: string[], tracked: string[] }. No line carries a value of an env var, a command line or a credential.
 */
export function diffManifests(before, after, pairs = {}) {
  const critical = [];
  const tracked = [];
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [bn, b] of Object.entries(before.ctrs)) {
    const an = pairs[bn] ?? bn;
    const a = after.ctrs[an];
    if (!a) {
      critical.push(`${bn}: the moved container ${an} is missing`);
      continue;
    }
    if (b.imageId !== a.imageId) critical.push(`${bn}: the image id changed (${b.image} -> ${a.image})`);
    else if (!eq(b.repoDigests, a.repoDigests)) critical.push(`${bn}: the registry digests of the image changed`);
    // An engine that carries its password on the command line (Redis family) is judged by THAT password, as a hash of the value the server
    // starts with: Coolify spells it `--requirepass "$REDIS_PASSWORD"` with the value in the env, Tugra spells it as a literal and sets no
    // env var. The byte shape of the command and the mirror env var are then TRACKED; the password itself is CRITICAL.
    const cmdPw = b.carried ?? null;
    const afterPw = a.carried ?? null;
    if (cmdPw !== null && afterPw === null) critical.push(`${bn}: the password the engine started with on its command line is no longer there`);
    else if (cmdPw !== null && cmdPw !== afterPw) critical.push(`${bn}: the password on the engine's command line changed`);
    else if (cmdPw === null && afterPw !== null) critical.push(`${bn}: the engine now starts with a password on its command line that the source did not have`);
    const sameCmdPw = cmdPw !== null && cmdPw === afterPw;
    const keys = new Set([...Object.keys(b.env), ...Object.keys(a.env)]);
    for (const k of [...keys].sort()) {
      if (b.env[k] === a.env[k]) continue;
      const what = `${b.env[k] === undefined ? "was added" : a.env[k] === undefined ? "was dropped" : "changed"}`;
      if (sameCmdPw && CARRY_MIRROR_ENV.test(k)) tracked.push(`${bn}: env ${k} ${what} [carry] (the password is carried on the command line and compared there)`);
      else if (ROOT_ENV.test(k)) tracked.push(`${bn}: env ${k} ${what} [root] (the separate superuser password: Tugra uses one password for the user and root)`);
      else if (CRITICAL_ENV.test(k)) critical.push(`${bn}: env ${k} ${what}`);
      else if (b.urls[k] === undefined && a.urls[k] === undefined) tracked.push(`${bn}: env ${k} ${b.env[k] === undefined ? "was added" : a.env[k] === undefined ? "was dropped" : "changed"}`);
    }
    for (const k of [...new Set([...Object.keys(b.urls), ...Object.keys(a.urls)])].sort()) {
      const x = b.urls[k];
      const y = a.urls[k];
      if (!x || !y) critical.push(`${bn}: connection URL ${k} ${!x ? "was added" : "was dropped"}`);
      else {
        if (x.shape !== y.shape) critical.push(`${bn}: connection URL ${k}: user, password, port or path changed`);
        if (x.host !== y.host) tracked.push(`${bn}: connection URL ${k}: host ${x.host} -> ${y.host} [host]`);
      }
    }
    if (b.cmd !== a.cmd) {
      if (sameCmdPw) tracked.push(`${bn}: the command line differs [carry] (the password on it is the same)`);
      else critical.push(`${bn}: the command line changed (an engine can carry its password there)`);
    }
    if (!eq(b.ports, a.ports)) critical.push(`${bn}: published ports ${JSON.stringify(b.ports)} -> ${JSON.stringify(a.ports)}`);
    if (b.entrypoint !== a.entrypoint) tracked.push(`${bn}: entrypoint changed`);
    if (b.user !== a.user) tracked.push(`${bn}: user ${b.user || "(image)"} -> ${a.user || "(image)"}`);
    if (b.restart !== a.restart) tracked.push(`${bn}: restart policy ${b.restart} -> ${a.restart}`);
    if (!eq(b.health, a.health)) tracked.push(`${bn}: healthcheck ${b.health ? "differs" : "was added"}${a.health ? "" : " (dropped)"}`);
    if (b.memory !== a.memory) tracked.push(`${bn}: memory limit ${b.memory} -> ${a.memory}`);
    if (b.nanoCpus !== a.nanoCpus) tracked.push(`${bn}: cpu limit ${b.nanoCpus} -> ${a.nanoCpus}`);
    if (!eq(Object.keys(b.labels), Object.keys(a.labels))) tracked.push(`${bn}: labels differ (${Object.keys(b.labels).length} -> ${Object.keys(a.labels).length})`);
    if (!eq(Object.keys(b.networks), Object.keys(a.networks))) tracked.push(`${bn}: networks ${Object.keys(b.networks).join(",")} -> ${Object.keys(a.networks).join(",")}`);
    if (!eq(Object.values(b.networks).flat(), Object.values(a.networks).flat())) tracked.push(`${bn}: network aliases ${JSON.stringify(Object.values(b.networks).flat())} -> ${JSON.stringify(Object.values(a.networks).flat())}`);
    if (!eq(b.mounts.map((m) => m.dest), a.mounts.map((m) => m.dest))) tracked.push(`${bn}: mount destinations differ`);
    if (bn !== an) tracked.push(`${bn}: the container is now named ${an} [name]`);
  }
  return { critical, tracked };
}

function docker(bin, args) {
  const [cmd, ...pre] = bin.split(/\s+/);
  return execFileSync(cmd, [...pre, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
}

function capture(bin, names) {
  const ctrs = {};
  for (const n of names) {
    const insp = JSON.parse(docker(bin, ["inspect", n]))[0];
    let image = null;
    try { image = JSON.parse(docker(bin, ["image", "inspect", insp.Image]))[0]; } catch { /* a local image has no digest: an empty list */ }
    ctrs[n] = normalise(insp, image);
  }
  return { ctrs };
}

function main() {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === "capture") {
    let bin = "docker";
    const names = [];
    for (let i = 0; i < a.length; i++) {
      if (a[i] === "--docker") bin = a[++i];
      else names.push(a[i]);
    }
    process.stdout.write(JSON.stringify(capture(bin, names)));
    return;
  }
  if (cmd === "diff") {
    const [bf, af, ...rest] = a;
    const pairs = {};
    let strict = false;
    let strictHost = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--map") { const [k, v] = rest[++i].split("="); pairs[k] = v; }
      else if (rest[i] === "--strict") strict = true;
      else if (rest[i] === "--strict-host") strictHost = true;
      else throw new Error(`unknown flag ${rest[i]}`);
    }
    const r = diffManifests(JSON.parse(readFileSync(bf, "utf8")), JSON.parse(readFileSync(af, "utf8")), pairs);
    for (const l of r.critical) console.log(`CRITICAL ${l}`);
    for (const l of r.tracked) console.log(`TRACKED  ${l}`);
    // the container's own name is how Tugra names what it starts: it cannot be "unchanged", so --strict leaves it out
    const failing = r.critical.length + (strict ? r.tracked.filter((l) => !l.endsWith("[name]")).length : strictHost ? r.tracked.filter((l) => l.endsWith("[host]")).length : 0);
    console.log(`DIFF critical=${r.critical.length} tracked=${r.tracked.length}`);
    process.exit(failing > 0 ? 1 : 0);
  }
  throw new Error("usage: manifest-diff.mjs capture|diff");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (e) { console.error(`manifest-diff: ${e.message}`); process.exit(2); }
}
