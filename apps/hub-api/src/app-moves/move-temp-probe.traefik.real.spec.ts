import { spawn } from "node:child_process";
import { docker, haveDocker } from "../image-carry/testing/docker-hosts-lab";
import { PROXY_IMAGE } from "../deploy/deploy-script";
import { buildTempProbeScript, parseTempProbe, tempProbeOk } from "./move-temp-probe";

/**
 * The temporary-address probe against the REAL proxy Tugra runs (acceptance of 10 Dec 2026, E2): Traefik answers a name it has no router for
 * with its own 404, and it drops the router of an unhealthy container. Neither is the app. Every container here carries a run label, and
 * this Traefik only sees containers with that label (its docker provider's constraint), so nothing else on the daemon is routed.
 */
const RUN = `p${process.pid}${Math.floor(Math.random() * 1e6)}`;
/** busybox's own httpd stands in for the app (Alpine's busybox has no httpd applet). */
const WEB = "busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
// where the daemon's own host has its socket: a rootless docker keeps it elsewhere (/run/user/<uid>/docker.sock)
const SOCKET = process.env.TUGRA_TEST_DOCKER_SOCKET || "/var/run/docker.sock";
const PROXY = `tugra-test-probe-traefik-${RUN}`;
const names = { ok: `tugra-test-probe-ok-${RUN}`, own404: `tugra-test-probe-own404-${RUN}`, sick: `tugra-test-probe-sick-${RUN}` };

const bash = (script: string): Promise<string> =>
  new Promise((resolve) => {
    const c = spawn("bash", ["-c", script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    let out = "";
    c.stdout.on("data", (b: Buffer) => (out += b.toString()));
    c.on("close", () => resolve(out));
  });

(haveDocker() ? describe : describe.skip)("the temporary-address probe against a real Traefik (the proxy Tugra runs)", () => {
  let port = 0;
  const probe = async (host: string) => parseTempProbe(await bash(buildTempProbeScript({ host, address: "127.0.0.1", https: false, port, maxTimeSec: 5 })));
  /** A web container routed by Traefik for `host`: busybox httpd serving `page` at / (anything else is its own 404). */
  const app = (name: string, host: string, page: string, extra: string[] = []) => {
    const r = docker(null, [
      "run", "-d", "--name", name, "-l", `tugra.test.run=${RUN}`, "-l", "traefik.enable=true",
      "-l", `traefik.http.routers.${name}.rule=Host(\`${host}\`)`, "-l", `traefik.http.routers.${name}.entrypoints=web`,
      "-l", `traefik.http.services.${name}.loadbalancer.server.port=80`, ...extra,
      WEB, "sh", "-c", `mkdir -p /www && printf '%s' '${page}' > /www/index.html && exec httpd -f -p 80 -h /www`,
    ]);
    if (r.status !== 0) throw new Error(`run ${name}: ${r.stderr}`);
  };
  const until = async (what: string, ok: () => Promise<boolean>) => {
    for (let i = 0; i < 60; i++) {
      if (await ok()) return;
      await new Promise((res) => setTimeout(res, 1000));
    }
    // no router at all usually means this Traefik cannot read the daemon's socket: its own log says so
    const log = docker(null, ["logs", "--tail", "20", PROXY]);
    throw new Error(`timed out waiting for ${what}\n${log.stdout}${log.stderr}`);
  };

  beforeAll(async () => {
    for (const img of [PROXY_IMAGE, WEB]) {
      if (docker(null, ["image", "inspect", img]).status !== 0 && docker(null, ["pull", "-q", img]).status !== 0) throw new Error(`cannot pull ${img}`);
    }
    const r = docker(null, [
      "run", "-d", "--name", PROXY, "-l", `tugra.test.run=${RUN}`, "-p", "127.0.0.1::80", "-v", `${SOCKET}:/var/run/docker.sock:ro`, PROXY_IMAGE,
      "--entrypoints.web.address=:80", "--providers.docker=true", "--providers.docker.exposedbydefault=false",
      `--providers.docker.constraints=Label(\`tugra.test.run\`,\`${RUN}\`)`,
    ]);
    if (r.status !== 0) throw new Error(`traefik: ${r.stderr}`);
    port = Number(docker(null, ["port", PROXY, "80"]).stdout.trim().split("\n")[0].split(":").pop());
    app(names.ok, "ok.example.test", "the app itself");
    // an app with no page at / (busybox httpd answers its own 404 there)
    const r2 = docker(null, [
      "run", "-d", "--name", names.own404, "-l", `tugra.test.run=${RUN}`, "-l", "traefik.enable=true",
      "-l", `traefik.http.routers.${names.own404}.rule=Host(\`api.example.test\`)`, "-l", `traefik.http.routers.${names.own404}.entrypoints=web`,
      "-l", `traefik.http.services.${names.own404}.loadbalancer.server.port=80`,
      WEB, "sh", "-c", "mkdir -p /www/v1 && printf ok > /www/v1/health && exec httpd -f -p 80 -h /www",
    ]);
    if (r2.status !== 0) throw new Error(`run own404: ${r2.stderr}`);
    app(names.sick, "sick.example.test", "never seen", ["--health-cmd", "false", "--health-interval", "1s", "--health-retries", "1"]);
    await until("the router of the healthy app", async () => (await probe("ok.example.test"))?.status === 200);
    // the API's router is ready when busybox's own 404 page comes back through Traefik (checked without the probe under test)
    await until("the router of the API", async () => (await bash(`curl -s -H 'Host: api.example.test' http://127.0.0.1:${port}/`)).includes("The requested URL was not found"));
    await until("the unhealthy app's health to fail", async () => docker(null, ["inspect", "-f", "{{.State.Health.Status}}", names.sick]).stdout.trim() === "unhealthy");
  }, 300_000);

  afterAll(() => {
    docker(null, ["rm", "-f", PROXY, names.ok, names.own404, names.sick]);
  });

  it("an app Traefik routes to answers, and that is the app", async () => {
    const a = await probe("ok.example.test");
    expect(a).toEqual({ status: 200, curlExit: 0, control: "differs" });
    expect(tempProbeOk(a)).toBe(true);
  }, 60_000);

  it("a name Traefik has no router for gets Traefik's own 404: not the app, never ok", async () => {
    const a = await probe("missing.example.test");
    expect(a).toEqual({ status: 404, curlExit: 0, control: "same" });
    expect(tempProbeOk(a)).toBe(false);
  }, 60_000);

  it("an unhealthy app whose router Traefik dropped: Traefik's 404 again, never ok", async () => {
    const a = await probe("sick.example.test");
    expect(a).toEqual({ status: 404, curlExit: 0, control: "same" });
    expect(tempProbeOk(a)).toBe(false);
  }, 60_000);

  it("an app that answers / with a 404 of its own (an API without a root page) is the app", async () => {
    const a = await probe("api.example.test");
    expect(a).toEqual({ status: 404, curlExit: 0, control: "differs" });
    expect(tempProbeOk(a)).toBe(true);
  }, 60_000);
});
