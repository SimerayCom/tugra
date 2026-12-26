import { buildRecreateDeployScript, buildRollingDeployScript, type AppSpec } from "./deploy-script";
import { parseStepLine, stepMark } from "./failure-reason";
import { asStageTimings, StageClock, stageMark, stageTimingsOf } from "./stage-timings";

const N = "0123456789abcdef0123456789abcdef";
const OTHER = "f".repeat(32);

/** Lines with the second they arrive in. */
function live(lines: [number, string][], now: number | null, nonce: string | null = N) {
  const c = new StageClock(nonce, "arrival");
  for (const [s, l] of lines) c.line(l, s * 1000);
  return c.timings(now === null ? null : now * 1000);
}

describe("how long each stage of a deploy took", () => {
  it("a stage lasts until the next one begins; the open one until now", () => {
    const t = live(
      [[0, `TUGRA_STEP=source:${N}:1766780000.5`], [4, `TUGRA_STEP=build:${N}`], [64, `TUGRA_BUILD_DONE=${N}`], [66, `TUGRA_STEP=start:${N}`], [67, `TUGRA_STEP=health:${N}`], [77, `TUGRA_STAGE=cutover:${N}`], [80, `TUGRA_STAGE=soak:${N}:1`]],
      110,
    );
    expect(t).toEqual({ v: 1, ms: { source: 4000, build: 60000, start: 1000, health: 10000, cutover: 33000 }, build: null });
    expect(live([[0, `TUGRA_STEP=health:${N}`], [10, `TUGRA_STAGE=soak:${N}:1766780000`]], 40)?.ms).toEqual({ health: 10000, soak: 30000 });
  });

  it("a stage that runs twice counts both times, and a clock that goes back never makes a negative time", () => {
    expect(live([[0, `TUGRA_STEP=pull:${N}`], [5, `TUGRA_STEP=build:${N}`], [9, `TUGRA_STEP=pull:${N}`], [12, `TUGRA_STEP=start:${N}`], [10, `TUGRA_STEP=health:${N}`]], 11)?.ms).toEqual({ pull: 8000, build: 4000, start: 0, health: 1000 });
  });

  it("only this deploy's own markers count, and without a nonce nothing does", () => {
    expect(live([[0, `TUGRA_STEP=build:${OTHER}`], [1, "TUGRA_STEP=build"], [2, `TUGRA_STAGE=build:${N}`], [3, `TUGRA_STEP=nope:${N}`]], 9)).toBeNull();
    expect(live([[0, `TUGRA_STEP=build:${N}`]], 9, null)).toBeNull();
  });

  it("reads the cache hits, the package install and the image export from BuildKit's plain progress", () => {
    const t = live(
      [
        [0, `TUGRA_STEP=build:${N}`],
        [0, "#1 [internal] load build definition from Dockerfile"],
        [0, "#1 DONE 0.0s"],
        [1, "#5 [builder 1/5] FROM docker.io/library/node:22@sha256:aaaa"],
        [1, "#5 CACHED"],
        [1, "#6 [builder 2/5] WORKDIR /app"],
        [1, "#6 CACHED"],
        [1, "#7 [builder 3/5] COPY package.json ./"],
        [1, "#7 CACHED"],
        [2, "#8 [builder 4/5] RUN --mount=type=cache,target=/root/.npm npm ci"],
        [3, "#8 0.812 #6 DONE 900.0s"], // what a command prints is never BuildKit's own line
        [30, "#8 [builder 4/5] RUN --mount=type=cache,target=/root/.npm npm ci"],
        [40, "#8 DONE 38.4s"],
        [41, "#9 [builder 5/5] RUN npm run build"],
        [60, "#9 DONE 19.0s"],
        [61, "#10 exporting to image"],
        [61, "#10 exporting layers"],
        [66, "#10 DONE 5.2s"],
        [67, `TUGRA_STEP=start:${N}`],
        [67, "#8 DONE 700.0s"], // the app's own output is not a build
      ],
      70,
    );
    expect(t?.build).toEqual({ steps: 4, cached: 2, installMs: 38400, exportMs: 5200 });
  });

  it.each([
    ["RUN npm ci", true],
    ["RUN corepack enable && pnpm install --frozen-lockfile", true],
    ["RUN yarn --frozen-lockfile", true],
    ["RUN yarn", true],
    ["RUN apt-get update && apt-get -y install build-essential", true],
    ["RUN apk --no-cache add git", true],
    ["RUN pip install -r requirements.txt", true],
    ["RUN yarn build", false],
    ["RUN npm ci && npm run build", false],
    ["RUN echo installing", false],
    ["COPY npm ci", false],
  ])("%s is a package install: %s", (step, install) => {
    const t = live([[0, `TUGRA_STEP=build:${N}`], [0, `#4 [2/3] ${step}`], [3, "#4 DONE 3.0s"]], 4);
    expect(t?.build).toEqual({ steps: 1, cached: 0, installMs: install ? 3000 : null, exportMs: null });
  });

  it("two builds in one deploy number their steps from 1 again and are added up", () => {
    const one = (at: number): [number, string][] => [[at, `TUGRA_STEP=build:${N}`], [at, "#4 [api 1/2] RUN npm ci"], [at + 2, "#4 DONE 2.0s"], [at + 2, "#5 [api 2/2] COPY . ."], [at + 2, "#5 CACHED"]];
    expect(live([...one(0), ...one(10)], 20)?.build).toEqual({ steps: 4, cached: 2, installMs: 4000, exportMs: null });
  });

  it("a deploy nobody followed: the servers' own clocks, text by text, without the stage each text ends in", () => {
    const build = `TUGRA_STEP=source:${N}:1766780000.250000\nx\r\nTUGRA_STEP=build:${N}:1766780004,750000\r\n#4 [1/2] RUN npm ci\n#4 DONE 9.0s\nTUGRA_STEP=push:${N}:1766780064\n…(truncated)`;
    const run = `TUGRA_STEP=start:${N}:1700000000\nTUGRA_STEP=health:${N}:1700000003\nTUGRA_STAGE=cutover:${N}:1700000013\n`;
    expect(stageTimingsOf([build, null, run], N)).toEqual({ v: 1, ms: { source: 4500, build: 59250, start: 3000, health: 10000 }, build: { steps: 1, cached: 0, installMs: 9000, exportMs: null } });
    expect(stageTimingsOf([`TUGRA_STEP=source:${N}\nTUGRA_STEP=build:${N}\nTUGRA_STEP=start:${N}:1700000000`], N)?.ms).toEqual({}); // an older script says no time
    expect(stageTimingsOf(["nothing", undefined], N)).toBeNull();
  });

  it("the stored column is checked before it is shown", () => {
    const good = { v: 1, ms: { build: 5, soak: 6 }, build: { steps: 3, cached: 1, installMs: null, exportMs: 2 } };
    expect(asStageTimings(good)).toEqual(good);
    expect(asStageTimings({ v: 1, ms: { build: -1, other: 4, start: "3" }, build: { steps: 1 } })).toEqual({ v: 1, ms: {}, build: null });
    for (const bad of [null, undefined, "x", { v: 2, ms: {} }, { v: 1 }]) expect(asStageTimings(bad)).toBeNull();
  });
});

describe("the markers in the scripts", () => {
  const spec = { id: "app1", source: "GIT", buildType: "DOCKERFILE", gitUrl: "https://git.example.com/a/b", gitBranch: "main", domain: "a.example.com", containerPort: 3000, env: {}, markNonce: N } as unknown as AppSpec;
  const gate = { retries: 2, intervalSec: 5, startPeriodSec: 0, probe: { kind: "httpExternal", port: 3000, path: "/" } as const };

  it("carry the server's time and still name the step", () => {
    expect(stepMark(N, "build")).toEqual([`echo "TUGRA_STEP=build:${N}:\${EPOCHREALTIME:-$(date +%s)}"`]);
    for (const time of ["", ":", ":1766780000", ":1766780000.123456", ":1766780000,123456"]) expect(parseStepLine(`TUGRA_STEP=build:${N}${time}`, N)).toBe("build");
    expect(parseStepLine(`TUGRA_STEP=build:${N}:x`, N)).toBeNull();
    expect(stageMark(null, "soak")).toEqual([]);
  });

  it("the switch starts after the health check passed, the watch only when there is a version to go back to", () => {
    const soaking = buildRollingDeployScript(spec, "v1", { ...gate, soak: { windowSec: 30, intervalSec: 5, timeoutSec: 5 } } as never);
    const order = [`TUGRA_STEP=health:${N}`, 'if [ "$healthy" = 1 ]; then', `TUGRA_STAGE=cutover:${N}`, "docker rename tugra_app1 ", 'if [ "$had_prev" = 1 ]; then', `TUGRA_STAGE=soak:${N}`, "post-cutover soak: watching"].map((s) => soaking.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const plain = buildRollingDeployScript(spec, "v1", gate);
    expect(plain).toContain(`TUGRA_STAGE=cutover:${N}`);
    expect(plain).not.toContain("TUGRA_STAGE=soak");
    expect(buildRecreateDeployScript(spec, "v1", gate)).not.toContain("TUGRA_STAGE=");
    expect(buildRollingDeployScript({ ...spec, markNonce: undefined }, "v1", gate)).not.toContain("TUGRA_STAGE");
  });
});
