#!/usr/bin/env node
// The fidelity manifest of the in-place and copy scenarios (L17, L18): what a container looked like before the move and after it.
//
//   manifest-diff.mjs capture [--docker "docker"] <container>...   stdout: the manifest JSON (no secret value: env values are hashed)
//   manifest-diff.mjs diff <before.json> <after.json> [--map src=dst ...] [--strict] [--strict-host]
//
// The rule being tested: a move keeps EVERYTHING identical unless the owner chose otherwise. The diff has two classes:
//   CRITICAL  the move must not change it: the image (id and registry digests), the database credentials (names of the env keys that
//             differ, never a value), the container command of an engine that carries its password there, the published host ports and
//             the shape (user, password, port, path, query) of every connection URL in an app's env.
//   TRACKED   a named, known difference of how the product starts a container (the name, the restart policy, the healthcheck, the
//             limits, the labels, the network and its aliases, the mounts, the host name inside a connection URL). It is printed as a
//             FINDING and does not fail the scenario unless --strict (every TRACKED line fails) or --strict-host (only the host name).
// An env VALUE never leaves this process: it is hashed (sha256, 12 hex) and a line only ever names the key.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = (v) => createHash("sha256").update(String(v)).digest("hex").slice(0, 12);
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** Env keys that carry a database identity: a difference is CRITICAL. */
export const CRITICAL_ENV = /^(POSTGRES_(USER|PASSWORD|DB)|MARIADB_(USER|PASSWORD|ROOT_PASSWORD|DATABASE)|MYSQL_(USER|PASSWORD|ROOT_PASSWORD|DATABASE)|REDIS_PASSWORD|MONGO_INITDB_.*)$/;

/** The part of a connection URL that is not the host, hashed, and the host itself (a name, not a secret). */
export function urlShape(v) {
  try {
    const u = new URL(v);
    return { host: u.hostname, shape: sha(`${u.protocol}${u.username}:${u.password}@${u.port}${u.pathname}${u.search}`) };
  } catch {
    return null;
  }
}

/** One container, normalised from `docker inspect` JSON plus its image's `RepoDigests`. Pure: the selftest feeds it a recorded inspect. */
export function normalise(insp, image) {
  const c = insp.Config ?? {};
  const h = insp.HostConfig ?? {};
  const env = {};
  const urls = {};
  for (const kv of c.Env ?? []) {
    const i = kv.indexOf("=");
    const k = i < 0 ? kv : kv.slice(0, i);
    const v = i < 0 ? "" : kv.slice(i + 1);
    env[k] = sha(v);
    if (URL_RE.test(v)) {
      const s = urlShape(v);
      if (s) urls[k] = s;
    }
  }
  const nets = {};
  for (const [n, v] of Object.entries(insp.NetworkSettings?.Networks ?? {})) nets[n] = [...new Set(v.Aliases ?? [])].filter((a) => !/^[0-9a-f]{12}$/.test(a)).sort();
  const ports = {};
  for (const [p, b] of Object.entries(h.PortBindings ?? {})) ports[p] = (b ?? []).map((x) => x.HostPort).sort();
  return {
    name: (insp.Name ?? "").replace(/^\//, ""),
    image: c.Image ?? "",
    imageId: insp.Image ?? "",
    repoDigests: [...(image?.RepoDigests ?? [])].sort(),
    env,
    urls,
    entrypoint: sha(JSON.stringify(c.Entrypoint ?? null)),
    cmd: sha(JSON.stringify(c.Cmd ?? null)),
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
    const keys = new Set([...Object.keys(b.env), ...Object.keys(a.env)]);
    for (const k of [...keys].sort()) {
      if (b.env[k] === a.env[k]) continue;
      if (CRITICAL_ENV.test(k)) critical.push(`${bn}: env ${k} ${b.env[k] === undefined ? "was added" : a.env[k] === undefined ? "was dropped" : "changed"}`);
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
    if (b.cmd !== a.cmd) critical.push(`${bn}: the command line changed (an engine can carry its password there)`);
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
    if (bn !== an) tracked.push(`${bn}: the container is now named ${an}`);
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
    const failing = r.critical.length + (strict ? r.tracked.length : strictHost ? r.tracked.filter((l) => l.endsWith("[host]")).length : 0);
    console.log(`DIFF critical=${r.critical.length} tracked=${r.tracked.length}`);
    process.exit(failing > 0 ? 1 : 0);
  }
  throw new Error("usage: manifest-diff.mjs capture|diff");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (e) { console.error(`manifest-diff: ${e.message}`); process.exit(2); }
}
