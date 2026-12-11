import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSecretBuildVar, secretMountSteps, secretsCacheId } from "./build-secret-args";
import { buildRunScript, type AppSpec } from "./deploy-script";

describe("which build variables are secrets", () => {
  it.each([
    ["API_TOKEN", "x"],
    ["JWT_ACCESS_SECRET", "x"],
    ["DB_PASSWORD", "x"],
    ["OPENAI_API_KEY", "x"],
    ["S3_ACCESS_KEY", "x"],
    ["APP_KEY", "base64:x"],
    ["SMTP_PASS", "x"],
    ["DATABASE_URL", "postgresql://user:pw@db:5432/app"],
    ["REDIS_URL", "redis://:pw@cache:6379"],
    ["NEXT_PUBLIC_DB", "postgres://u:pw@h/db"], // a password in the value is a secret whatever the name says
  ])("%s is", (k, v) => expect(isSecretBuildVar(k, v)).toBe(true));

  it.each([
    ["NODE_ENV", "production"],
    ["API_URL", "https://api.example.com"],
    ["REDIS_URL", "redis://cache:6379"],
    ["NEXT_PUBLIC_API_KEY", "pk"],
    ["VITE_MAPS_TOKEN", "pk"],
    ["STRIPE_PUBLISHABLE_KEY", "pk_live_x"],
    ["JWT_ACCESS_EXPIRES_IN", "15m"],
    ["PORT", "3000"],
  ])("%s is not", (k, v) => expect(isSecretBuildVar(k, v)).toBe(false));

  it("the cache id follows the values, needs the hub's salt, and says nothing without it", () => {
    const a = secretsCacheId("salt", { A: "1", B: "2" }, "once");
    expect(a).toBe(secretsCacheId("salt", { B: "2", A: "1" }, "other"));
    expect(a).not.toBe(secretsCacheId("salt", { A: "1", B: "3" }, "once"));
    expect(a).not.toBe(secretsCacheId("salt2", { A: "1", B: "2" }, "once"));
    expect(secretsCacheId(undefined, { A: "1" }, "once")).toBe("once");
  });
});

describe("the Dockerfile copy that mounts secrets (real bash + awk, stub docker)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "secargs-"));
    writeFileSync(join(dir, "docker"), '#!/bin/sh\necho "${DOCKER_VERSION:-29.1.3}"\n');
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const rewrite = (body: string, secrets: Record<string, string>, plain: string[] = [], env: Record<string, string> = {}) => {
    const d = mkdtempSync(join(dir, "w-"));
    writeFileSync(join(d, "Dockerfile"), body);
    const out = join(d, "out");
    const script = ["set -e", `sd=${d}`, ...secretMountSteps(join(d, "Dockerfile"), out, plain, secrets), 'printf "FLAG %s\\n" ${TUGRA_BX[@]+"${TUGRA_BX[@]}"}'].join("\n");
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}`, ...env }, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const flags = r.stdout.split("\n").filter((l) => l.startsWith("FLAG ")).map((l) => l.slice(5));
    return { file: readFileSync(out, "utf8"), log: r.stdout, flags, d };
  };
  const M = (...k: string[]) => k.map((x) => ` --mount=type=secret,id=${x},env=${x}`).join("");

  it("mounts the secret on every RUN and declares only the plain variables, when the Dockerfile just reads it in RUN", () => {
    const r = rewrite(
      "FROM node:22 AS build\nARG DB_PASSWORD\nRUN echo $DB_PASSWORD \\\n    && npm run build\n# RUN not an instruction\nrun true\nFROM nginx\nCOPY --from=build /a /b\n",
      { DB_PASSWORD: "hunter2" },
      ["API_URL"],
    );
    expect(r.file).toBe(
      `FROM node:22 AS build\nARG API_URL\nARG DB_PASSWORD\nRUN${M("DB_PASSWORD")} echo $DB_PASSWORD \\\n    && npm run build\n# RUN not an instruction\nRUN${M("DB_PASSWORD")} true\nFROM nginx\nARG API_URL\nCOPY --from=build /a /b\n`,
    );
    expect(r.flags).toEqual(["--secret", `id=DB_PASSWORD,src=${r.d}/ba_DB_PASSWORD`]);
    expect(readFileSync(join(r.d, "ba_DB_PASSWORD"), "utf8")).toBe("hunter2");
    expect(r.log).toContain("DB_PASSWORD is passed as a build secret");
    expect(r.log).not.toContain("hunter2");
  });

  it.each([
    ["ENV copies it", "FROM x\nARG API_TOKEN\nENV TOKEN=$API_TOKEN\nRUN true\n", "uses it in ENV (line 3)"],
    ["braces on a continued ENV line", "FROM x\nENV A=1 \\\n    B=${API_TOKEN}\n", "uses it in ENV (line 3)"],
    ["its ARG has a default", "FROM x\nARG API_TOKEN=dummy\nRUN true\n", "default value (line 2)"],
    ["FROM uses it", "ARG API_TOKEN\nFROM reg/${API_TOKEN}/img\n", "uses it in FROM"],
    ["a COPY heredoc expands it", "FROM x\nCOPY <<EOF /c\nkey=$API_TOKEN\nEOF\n", "uses it in COPY"],
    ["an old frontend is pinned", "# syntax=docker/dockerfile:1.4\nFROM x\nRUN true\n", "# syntax line"],
  ])("stays a build argument when %s", (_n, body, why) => {
    const r = rewrite(body, { API_TOKEN: "s3cr3t" });
    expect(r.flags).toEqual(["--build-arg", "API_TOKEN=s3cr3t"]);
    expect(r.file).not.toContain("--mount=type=secret");
    expect(r.file).toContain("ARG API_TOKEN");
    expect(r.log).toContain("API_TOKEN stays a build argument");
    expect(r.log).toContain(why);
  });

  it("stays a build argument on a Docker without the option", () => {
    const r = rewrite("FROM x\nRUN true\n", { API_TOKEN: "s" }, [], { DOCKER_VERSION: "27.5.1" });
    expect(r.flags).toEqual(["--build-arg", "API_TOKEN=s"]);
    expect(r.log).toContain("older than the secret mount option");
  });

  it("moves one and keeps another in the same file; a longer name is not a use of a shorter one", () => {
    const r = rewrite("# syntax=docker/dockerfile:1\nFROM x\nENV U=$API_TOKEN_URL\nENV K=$KEEP_SECRET\nRUN true\n", { API_TOKEN: "a", KEEP_SECRET: "b" });
    expect(r.flags).toEqual(["--secret", `id=API_TOKEN,src=${r.d}/ba_API_TOKEN`, "--build-arg", "KEEP_SECRET=b"]);
    expect(r.file).toContain(`RUN${M("API_TOKEN")} true`);
    expect(r.file).toContain("FROM x\nARG KEEP_SECRET\n");
  });

  it("leaves heredoc bodies alone and sees the instructions after them", () => {
    const r = rewrite("FROM x\nRUN <<-EOF\n\techo $API_TOKEN\n\tRUN nothing\n\tEOF\nRUN cat <<<hi; echo $((1<<2))\nRUN true\n", { API_TOKEN: "a" });
    expect(r.file).toBe(`FROM x\nRUN${M("API_TOKEN")} <<-EOF\n\techo $API_TOKEN\n\tRUN nothing\n\tEOF\nRUN${M("API_TOKEN")} cat <<<hi; echo $((1<<2))\nRUN${M("API_TOKEN")} true\n`);
  });

  it("values with quotes and spaces reach the build argument unchanged", () => {
    const r = rewrite("FROM x\nENV A=$API_TOKEN\n", { API_TOKEN: "a 'b' \"c\" $d" });
    expect(r.flags).toEqual(["--build-arg", "API_TOKEN=a 'b' \"c\" $d"]);
  });
});

describe("the deploy script", () => {
  const base = { id: "appA", name: "w", image: null, port: 3000, env: {}, domain: null, source: "GIT", gitUrl: "https://g/x.git", gitBranch: "main", buildType: "DOCKERFILE" } as unknown as AppSpec;
  const buildLine = (s: string) => s.split("\n").find((l) => l.includes("docker build "))!;

  it("is unchanged for an app without secrets", () => {
    const s = buildRunScript({ ...base, buildArgs: { API_URL: "https://a" } }, "v1");
    expect(s).not.toContain("TUGRA_BX");
    expect(s).not.toContain("TUGRA_SECRETS_ID");
  });

  it("puts the secrets id into the cache key for explicit build secrets too", () => {
    const one = buildLine(buildRunScript({ ...base, buildSecrets: { NPM_TOKEN: "a" }, buildCacheSalt: "s" }, "v1"));
    const two = buildLine(buildRunScript({ ...base, buildSecrets: { NPM_TOKEN: "b" }, buildCacheSalt: "s" }, "v1"));
    const id = (l: string) => /TUGRA_SECRETS_ID=([0-9a-f]+)/.exec(l)?.[1];
    expect(id(one)).toBeDefined();
    expect(id(one)).not.toBe(id(two));
  });
});
