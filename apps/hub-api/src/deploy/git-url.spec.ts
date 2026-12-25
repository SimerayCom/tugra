import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateAppSchema, SetSourceSchema } from "../applications/dto";
import { buildGitCheckScript } from "../app-moves/move-preflight-probe";
import { type AppSpec, gitCloneSteps, gitRemoteHeadScript, gitUrlHost, gitUrlOrigin } from "./deploy-script";
import { gitAskpass, gitAuthUrl, parseHttpsGitUrl, sameGitRepo } from "./git-url";

/** Every address form people clone from: these keep working. */
const PLAIN: [string, { url: string; origin: string; secret?: string }][] = [
  ["https://github.com/acme/app.git", { url: "https://github.com/acme/app.git", origin: "github.com" }],
  ["https://github.com/acme/app", { url: "https://github.com/acme/app", origin: "github.com" }],
  ["https://GitHub.com/Acme/App/", { url: "https://github.com/Acme/App/", origin: "github.com" }],
  ["HTTPS://gitlab.com/group/sub/group/app.git", { url: "https://gitlab.com/group/sub/group/app.git", origin: "gitlab.com" }],
  ["https://git.example.com:3000/acme/app.git", { url: "https://git.example.com:3000/acme/app.git", origin: "git.example.com:3000" }],
  ["https://git.example.com:443/acme/app.git", { url: "https://git.example.com/acme/app.git", origin: "git.example.com" }],
  ["https://example.com/gitea/acme/app.git", { url: "https://example.com/gitea/acme/app.git", origin: "example.com" }],
  ["https://dev.azure.com/org/My%20Project/_git/app", { url: "https://dev.azure.com/org/My%20Project/_git/app", origin: "dev.azure.com" }],
  ["https://git.example.com/~user/app.git", { url: "https://git.example.com/~user/app.git", origin: "git.example.com" }],
  ["https://git_server:8443/a/b", { url: "https://git_server:8443/a/b", origin: "git_server:8443" }],
  ["https://10.0.0.5:3000/a/b.git", { url: "https://10.0.0.5:3000/a/b.git", origin: "10.0.0.5:3000" }],
  ["https://[2001:db8::1]:3000/a/b.git", { url: "https://[2001:db8::1]:3000/a/b.git", origin: "[2001:db8::1]:3000" }],
  [" https://github.com/acme/app.git ", { url: "https://github.com/acme/app.git", origin: "github.com" }],
  ["https://user:s3cret@github.com/x/y.git", { url: "https://github.com/x/y.git", origin: "github.com", secret: "s3cret" }],
  ["https://ghp_TOKEN@github.com/x/y", { url: "https://github.com/x/y", origin: "github.com", secret: "ghp_TOKEN" }],
];

/** Not a repository address: there is no single way to read them, so nothing reads them. */
const NOT_PLAIN = [
  "https://a.example?@b.example/o/r",
  "https://a.example#@b.example/o/r",
  "https://a.example\\@b.example/o/r",
  "https://x@a.example?@b.example/o/r",
  "https://x@a.example#@b.example/o/r",
  "https://x@a.example\\@b.example/o/r",
  "https://x@y@b.example/o/r",
  "https://b.example/o/r?ref=main",
  "https://b.example/o/r#main",
  "https://b.example/o/r\nhttps://a.example/",
  "https://b.example/o/%0ar",
  "https://b.exämple/o/r",
  "https://b.example%2f.a.example/o/r",
  "https://b.example:/o/r",
  "https://b.example:0/o/r",
  "https://b.example:99999/o/r",
  "https://b.example:80:81/o/r",
  "https://b.example",
  "https://b.example/",
  "https:///o/r",
  "https:/b.example/o/r",
  "https://-b.example/o/r",
  "https://[::1/o/r",
  "http://b.example/o/r",
  "git@b.example:o/r.git",
  "",
];

describe("parseHttpsGitUrl", () => {
  it.each(PLAIN)("reads %s", (raw, want) => {
    const u = parseHttpsGitUrl(raw)!;
    expect(u).toMatchObject({ url: want.url, origin: want.origin, secret: want.secret ?? null });
    expect(parseHttpsGitUrl(u.url)).toEqual({ ...u, secret: null }); // the rebuilt address reads the same
    // the platform's own URL parser names the same server
    expect(new URL(u.url).host).toBe(want.origin);
  });

  it.each(NOT_PLAIN)("does not read %j", (raw) => {
    expect(parseHttpsGitUrl(raw)).toBeNull();
  });

  it("the host helpers give the parser's answer for https, and keep the ssh forms", () => {
    expect(gitUrlHost("https://git.example.com:3000/a/b")).toBe("git.example.com");
    expect(gitUrlOrigin("https://git.example.com:3000/a/b")).toBe("git.example.com:3000");
    for (const raw of NOT_PLAIN.filter((u) => u.startsWith("https:"))) {
      expect(gitUrlHost(raw)).toBeNull();
      expect(gitUrlOrigin(raw)).toBeNull();
    }
    expect(gitUrlOrigin("git@gitlab.com:acme/app.git")).toBe("gitlab.com");
    expect(gitUrlOrigin("ssh://git@host.example:22/acme/app.git")).toBe("host.example");
    expect(gitAuthUrl("https://git.example.com:3000/a/b")).toBe("https://x-access-token@git.example.com:3000/a/b");
  });
});

describe("sameGitRepo", () => {
  it("ignores letter case, .git, a trailing slash, the usual port and a stored credential", () => {
    const base = "https://github.com/acme/app";
    for (const same of ["https://github.com/acme/app.git", "https://github.com/Acme/App/", "https://github.com:443/acme/app", "https://t@github.com/acme/app.git"]) expect(sameGitRepo(base, same)).toBe(true);
    for (const other of ["https://github.com/acme/other", "https://github.com/acme/app/x", "https://gitlab.com/acme/app", "https://github.com:8443/acme/app", "git@github.com:acme/app.git", null]) expect(sameGitRepo(base, other)).toBe(false);
  });
});

describe("the request schemas", () => {
  const create = (gitUrl: string) => CreateAppSchema.safeParse({ name: "a", serverId: "s", source: "GIT", gitUrl }).success;
  const edit = (gitUrl: string) => SetSourceSchema.safeParse({ gitUrl }).success;
  it("take the plain https forms and ssh", () => {
    for (const [raw] of PLAIN.filter(([u]) => u.startsWith("https://"))) expect([raw, create(raw), edit(raw)]).toEqual([raw, true, true]);
    for (const ssh of ["git@github.com:acme/app.git", "ssh://git@host.example:22/acme/app.git"]) expect([create(ssh), edit(ssh)]).toEqual([true, true]);
  });
  it("refuse any other https form", () => {
    for (const raw of NOT_PLAIN) if (!raw.startsWith("git@")) expect([raw, create(raw), edit(raw)]).toEqual([raw, false, false]);
  });
});

describe("a credential goes with a plain address only", () => {
  const NONCE = "0123456789abcdef0123456789abcdef";
  const app = (gitUrl: string): AppSpec => ({ id: "abc", source: "GIT", gitUrl, gitBranch: "main", gitToken: "tok-VALUE" }) as unknown as AppSpec;
  const enc = Buffer.from("tok-VALUE").toString("base64");
  const askpassOf = (s: string) => Buffer.from(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > "\$(?:sd|D)\/askpass"/.exec(s)![1], "base64").toString();

  it("a stored address of another form stops the clone, the branch check and the move check before the token is written", () => {
    for (const raw of ["https://a.example?@b.example/o/r", "https://a.example#@b.example/o/r", "https://a.example\\@b.example/o/r", "https://x@a.example?@b.example/o/r"]) {
      const clone = gitCloneSteps(app(raw), "/tmp/b").join("\n");
      const head = gitRemoteHeadScript(app(raw), NONCE);
      for (const s of [clone, head]) {
        expect(s).not.toContain(enc);
        expect(s).not.toContain("a.example");
      }
      expect(clone).not.toContain("git clone");
      expect(clone).toContain("exit 1");
      expect(() => buildGitCheckScript({ url: raw, branch: "main", sha: null, token: "tok-VALUE", sshKey: null })).toThrow(/address/);
    }
  });

  it("every script that hands git a token pins it to the repository's server", () => {
    const url = "https://git.example.com:3000/a/b.git";
    for (const s of [
      gitCloneSteps(app(url), "/tmp/b").join("\n"),
      gitCloneSteps({ ...app(url), gitSubmodules: true, gitLfs: true }, "/tmp/b").join("\n"),
      gitRemoteHeadScript(app(url), NONCE),
      buildGitCheckScript({ url, branch: "main", sha: "abc1234", token: "tok-VALUE", sshKey: null }),
    ]) {
      expect(askpassOf(s)).toBe(gitAskpass("git.example.com:3000"));
      expect(s).toContain("'https://x-access-token@git.example.com:3000/a/b.git'");
      expect(spawnSync("bash", ["-n", "-c", s]).status).toBe(0);
    }
  });

  it.each(["github.com", "git.example.com:3000", "git_server:3000", "[2001:db8::1]:3000"])("the askpass of %s answers its own two prompts and no other", (origin) => {
    const dir = mkdtempSync(join(tmpdir(), "askpass-"));
    try {
      writeFileSync(join(dir, "askpass"), gitAskpass(origin), { mode: 0o700 });
      writeFileSync(join(dir, "token"), "the-token");
      const ask = (prompt: string) => spawnSync("sh", [join(dir, "askpass"), prompt], { encoding: "utf8" });
      expect(ask(`Username for 'https://${origin}': `).stdout.trim()).toBe("x-access-token");
      expect(ask(`Password for 'https://x-access-token@${origin}': `).stdout).toBe("the-token");
      // git's own wording of the prompt, for the very address the scripts give it
      const fill = spawnSync("git", ["-c", "credential.helper=", "credential", "fill"], {
        input: `url=${gitAuthUrl(`https://${origin}/a/b.git`)}\n\n`,
        encoding: "utf8",
        env: { ...process.env, GIT_ASKPASS: join(dir, "askpass"), GIT_TERMINAL_PROMPT: "0" },
      });
      expect(fill.stdout).toContain("password=the-token");
      for (const other of ["Password for 'https://x-access-token@other.example': ", `Password for 'https://x-access-token@${origin}.other.example': `, "Password for 'https://x-access-token@2': ", ""]) {
        expect(ask(other)).toMatchObject({ status: 1, stdout: "" });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
