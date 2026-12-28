import { Fields, PlatformFileError, megabytesOf } from "./fields";
import { MAX_APPS, MAX_VARIABLES, newApp, type FileApp, type FileFleet } from "./model";
import { plainPath } from "./render";

/** Which process groups a table is for; a table that names none is for all of them. */
const groupsOf = (f: Fields, all: string[]): string[] => {
  const named = f.texts("processes");
  return named.length ? named : all;
};

/** Fly's `fly.toml`: one app for each process group. Fly keeps the secret values and the repository outside the file. */
export function readFly(root: Fields): FileFleet {
  const name = root.text("app") ?? "app";
  const processes = root.child("processes")?.pairs() ?? [];
  if (processes.length > MAX_APPS) throw new PlatformFileError("file_too_large");
  const groups = processes.length ? processes.map(([g]) => g) : ["app"];
  const apps = new Map<string, FileApp>();
  for (const g of groups) apps.set(g, newApp(`process:${g}`, groups.length === 1 || g === "app" || g === "web" ? name : `${name}-${g}`, "worker"));
  const each = (f: Fields, set: (a: FileApp) => void) => {
    for (const g of groupsOf(f, groups)) {
      const app = apps.get(g);
      if (app) set(app);
      else f.notes.add(f.at("processes"), "invalid_value");
    }
  };
  for (const [g, command] of processes) {
    const app = apps.get(g);
    if (!app || !command) continue;
    app.startCommand = command;
    app.startAs = "command";
  }

  const build = root.child("build");
  const image = build?.text("image");
  const dockerfile = plainPath(build?.text("dockerfile"));
  const target = build?.text("build-target");
  const usesPack = !!build && (build.has("builder") || build.has("buildpacks"));
  build?.skip("buildpacks", "builder", "buildpacks", "builtin", "settings");
  build?.skip("not_carried", "args", "ignorefile");
  build?.skip("platform_only", "compression", "compression_level");
  build?.done();
  const env = root.child("env")?.pairs() ?? [];
  if (env.length > MAX_VARIABLES) throw new PlatformFileError("file_too_large");
  const deploy = root.child("deploy");
  const release = deploy?.text("release_command");
  deploy?.skip("platform_only", "strategy", "max_unavailable", "wait_timeout", "release_command_vm", "release_command_timeout", "seed_command");
  deploy?.done();
  const grace = root.seconds("kill_timeout");
  for (const app of apps.values()) {
    app.image = image;
    app.build = usesPack ? "NIXPACKS" : "DOCKERFILE"; // Fly builds the repository's Dockerfile unless it is told to use a builder
    if (app.build === "DOCKERFILE" && !image) {
      app.dockerfilePath = dockerfile;
      app.dockerTarget = target;
    }
    for (const [key, value] of env) app.variables.set(key, { value });
    app.stopGraceSec = grace;
  }
  // the command runs once before a deploy, so it belongs to one app
  const first = apps.get("app") ?? apps.get("web") ?? [...apps.values()][0];
  if (first) first.releaseCommand = release;

  const http = root.child("http_service");
  if (http) {
    const port = http.number("internal_port");
    const checks = http.children("checks");
    each(http, (app) => {
      if (app.role !== "web") {
        app.role = "web";
        app.port = port;
      }
      readChecks(app, checks);
    });
    http.skip("platform_only", "force_https", "auto_stop_machines", "auto_start_machines", "min_machines_running", "concurrency", "machine_checks", "tls_options");
    http.skip("not_carried", "http_options");
    http.done();
  }
  for (const s of root.children("services")) {
    const port = s.number("internal_port");
    const web = s.children("ports").some((p) => {
      const handlers = p.texts("handlers");
      p.ignore("port", "force_https", "start_port", "end_port");
      p.skip("platform_only", "tls_options", "http_options", "proxy_proto_options");
      p.done();
      return handlers.includes("http");
    });
    const checks = s.children("http_checks");
    each(s, (app) => {
      if (web && app.role !== "web") {
        app.role = "web";
        app.port = port;
        readChecks(app, checks);
      } else if (port !== app.port) s.notes.add(s.at("internal_port"), "extra_port");
    });
    s.ignore("protocol");
    s.skip("not_carried", "tcp_checks", "script_checks");
    s.skip("platform_only", "force_https", "auto_stop_machines", "auto_start_machines", "min_machines_running", "concurrency");
    s.done();
  }
  for (const m of [...root.children("mounts"), ...root.children("mount")]) {
    const path = m.text("destination");
    const volume = m.text("source") ?? "data";
    if (path) each(m, (app) => app.volumes.push({ name: volume, path }));
    m.skip("platform_only", "initial_size", "snapshot_retention", "auto_extend_size_threshold", "auto_extend_size_increment", "auto_extend_size_limit", "scheduled_snapshots");
    m.done();
    m.notes.add(m.path, "volume_data");
  }
  for (const vm of root.children("vm")) {
    const memory = vm.text("memory") ?? vm.text("memory_mb");
    const cpus = vm.number("cpus") ?? sizeCpus(vm.text("size"));
    const mb = memory === undefined ? undefined : megabytesOf(memory);
    if (memory !== undefined && mb === undefined) vm.notes.add(vm.at("memory"), "invalid_value");
    each(vm, (app) => {
      app.memoryMb = mb ?? app.memoryMb;
      app.cpus = cpus ?? app.cpus;
    });
    vm.skip("platform_only", "cpu_kind", "host_dedication_id", "kernel_args", "persist_rootfs");
    vm.skip("not_carried", "gpu_kind", "gpus");
    vm.ignore("size");
    vm.done();
  }
  for (const r of root.children("restart")) {
    const policy = r.text("policy");
    const maxRetries = r.number("retries");
    each(r, (app) => {
      app.restart = { policy: policy === "never" ? "no" : (policy ?? "always"), ...(policy === "on-failure" ? { maxRetries } : {}) };
    });
    r.done();
  }
  root.skip("platform_only", "primary_region", "kill_signal", "console_command", "swap_size_mb", "metrics", "host_dedication_id", "sticky_sessions");
  root.skip("not_carried", "statics", "checks", "experimental");
  root.skip("config_files", "files");
  root.notes.add("secrets", "secrets_elsewhere");
  root.done();
  return { apps: [...apps.values()], databases: [] };
}

/** Tugra keeps one health check: the first is taken. */
function readChecks(app: FileApp, checks: Fields[]): void {
  checks.forEach((c, i) => {
    const health = {
      path: c.text("path") ?? "/",
      method: c.text("method")?.toUpperCase(),
      scheme: c.text("protocol")?.toLowerCase(),
      interval: c.seconds("interval"),
      timeout: c.seconds("timeout"),
      startPeriod: c.seconds("grace_period"),
    };
    c.skip("not_carried", "headers");
    c.ignore("tls_skip_verify", "tls_server_name", "restart_limit");
    c.done();
    if (i === 0) app.health = health;
    else c.notes.add(c.path, "not_carried");
  });
}

/** `shared-cpu-2x` has two processors. */
function sizeCpus(size: string | undefined): number | undefined {
  const m = /-(\d+)x$/.exec(size ?? "");
  return m ? Number(m[1]) : undefined;
}
