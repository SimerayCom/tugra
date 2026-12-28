import type { RawTransport } from "../../importer/sources/guarded-get";
import { ReportError, giteaReporter, githubReporter, githubSend, gitlabReporter, guardedSend, reportErrorOf, type CommitStatus, type Send } from "./git-reporter";
import { gitTarget, type TargetInput } from "./git-target";
import { commentBody, commentMark, panelBase, statusContext } from "./report-text";

const status: CommitStatus = { sha: "a".repeat(40), state: "cancelled", context: "tugra/production/shop", description: "Deployment cancelled", url: "https://panel.example.com/apps/a/deployments/d" };

function recorder(answer: unknown = { id: 7 }) {
  const calls: unknown[][] = [];
  const send: Send = async (...a) => {
    calls.push(a);
    return answer;
  };
  return { calls, send };
}

describe("what each host is sent", () => {
  it("GitHub", async () => {
    const { calls, send } = recorder();
    const r = githubReporter(send);
    await r.setStatus(status);
    expect(await r.createComment(12, "hi")).toBe("7");
    await r.updateComment(12, "7", "hi 2");
    expect(calls).toEqual([
      ["POST", `/statuses/${status.sha}`, { state: "error", context: status.context, description: status.description, target_url: status.url }],
      ["POST", "/issues/12/comments", { body: "hi" }],
      ["PATCH", "/issues/comments/7", { body: "hi 2" }],
    ]);
  });

  it("GitLab: the project is one path segment, the name of the status is its context", async () => {
    const { calls, send } = recorder();
    const r = gitlabReporter(send, "acme/tools/shop");
    await r.setStatus({ ...status, url: null });
    await r.createComment(3, "hi");
    await r.updateComment(3, "7", "hi 2");
    expect(calls).toEqual([
      ["POST", `/projects/acme%2Ftools%2Fshop/statuses/${status.sha}`, { state: "canceled", name: status.context, description: status.description }],
      ["POST", "/projects/acme%2Ftools%2Fshop/merge_requests/3/notes", { body: "hi" }],
      ["PUT", "/projects/acme%2Ftools%2Fshop/merge_requests/3/notes/7", { body: "hi 2" }],
    ]);
  });

  it("GitLab refuses a state the commit has already (400): it is there, so that is no failure", async () => {
    const answer = (code: number, there: unknown = []): Send => async (method) => (method === "GET" ? there : Promise.reject(reportErrorOf(code, null)));
    const same = [{ name: status.context, status: "canceled" }];
    await expect(gitlabReporter(answer(400, same), "a/b").setStatus(status)).resolves.toBeUndefined();
    // any other 400 is a refusal
    for (const there of [[], [{ name: "other", status: "canceled" }], [{ name: status.context, status: "failed" }], null]) await expect(gitlabReporter(answer(400, there), "a/b").setStatus(status)).rejects.toMatchObject({ problem: "refused" });
    await expect(gitlabReporter(answer(403, same), "a/b").setStatus(status)).rejects.toMatchObject({ problem: "no_permission" });
  });

  it("Gitea and Forgejo", async () => {
    const { calls, send } = recorder();
    const r = giteaReporter(send, "acme", "shop");
    await r.setStatus({ ...status, state: "failure", description: "x".repeat(300) });
    await r.updateComment(3, "7", "hi 2");
    expect(calls[0]).toEqual(["POST", `/repos/acme/shop/statuses/${status.sha}`, { state: "failure", context: status.context, description: `${"x".repeat(139)}…`, target_url: status.url }]);
    expect(calls[1]).toEqual(["PATCH", "/repos/acme/shop/issues/comments/7", { body: "hi 2" }]);
  });

  it("a comment is found again by its mark; an answer without an id is a refusal", async () => {
    const mark = commentMark("c1");
    const since = new Date("2026-12-28T10:00:00Z");
    const rows = recorder([{ id: 1, body: "other" }, { id: 2, body: `${mark}\ntext` }, { id: 3 }, null]);
    expect(await githubReporter(rows.send).findComment(5, mark, since)).toBe("2");
    expect(rows.calls[0][1]).toBe("/issues/5/comments?per_page=100&since=2026-12-28T10%3A00%3A00.000Z"); // a long discussion does not hide it
    expect(await gitlabReporter(rows.send, "a/b").findComment(5, commentMark("c2"), since)).toBeNull();
    await expect(githubReporter(recorder({ message: "no" }).send).createComment(5, "x")).rejects.toMatchObject({ problem: "refused" });
  });
});

describe("what an error answer means", () => {
  it("a missing permission, a spent limit, an unknown commit and a broken host are told apart", () => {
    const of = (...a: Parameters<typeof reportErrorOf>) => [reportErrorOf(...a).problem, reportErrorOf(...a).retryAfterMs];
    expect(of(403, null)).toEqual(["no_permission", null]);
    expect(of(401, null)).toEqual(["no_permission", null]);
    expect(of(403, "30")).toEqual(["rate_limited", 30_000]);
    expect(of(429, null)).toEqual(["rate_limited", null]);
    expect(of(403, null, String(Math.floor(Date.now() / 1000) + 600))[0]).toBe("rate_limited");
    expect(of(404, null)).toEqual(["not_found", null]);
    expect(of(502, null)).toEqual(["unreachable", null]);
    expect(of(422, null)).toEqual(["refused", null]);
  });
});

describe("sending", () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  it("GitHub: the token goes to api.github.com only, and no error repeats it", async () => {
    expect(() => githubSend("https://evil.example/repos/a/b", "tok")).toThrow(ReportError);
    const seen: [string, RequestInit][] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push([url, init]);
      return new Response("tok is bad", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } });
    }) as never;
    const e = await githubSend("https://api.github.com/repos/a/b", "tok")("POST", "/statuses/x", { state: "success" }).catch((x: Error) => x);
    expect(e).toMatchObject({ problem: "rate_limited" });
    expect((e as Error).message).not.toContain("tok");
    expect(seen[0][0]).toBe("https://api.github.com/repos/a/b/statuses/x");
    expect(seen[0][1]).toMatchObject({ method: "POST", body: '{"state":"success"}', headers: { Authorization: "Bearer tok" } });
    globalThis.fetch = (async () => Promise.reject(new Error("tok"))) as never;
    await expect(githubSend("https://api.github.com/repos/a/b", "tok")("GET", "")).rejects.toMatchObject({ problem: "unreachable", message: "unreachable" });
  });

  it("GitHub: a renamed repository is followed with the same request, and only within the API", async () => {
    const seen: string[] = [];
    const go = (location: string) => {
      seen.length = 0;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        seen.push(`${init.method} ${url} ${init.redirect}`);
        return seen.length === 1 ? new Response(null, { status: 307, headers: { location } }) : new Response("{}", { status: 201 });
      }) as never;
      return githubSend("https://api.github.com/repos/a/b", "tok")("POST", "/statuses/x", {});
    };
    await go("https://api.github.com/repositories/7/statuses/x");
    expect(seen).toEqual(["POST https://api.github.com/repos/a/b/statuses/x manual", "POST https://api.github.com/repositories/7/statuses/x manual"]);
    await expect(go("https://evil.example/x")).rejects.toMatchObject({ problem: "refused" });
    expect(seen).toHaveLength(1);
  });

  it("GitHub: a burst limit without a header is no missing permission", async () => {
    globalThis.fetch = (async () => new Response('{"message":"You have exceeded a secondary rate limit."}', { status: 403 })) as never;
    await expect(githubSend("https://api.github.com/repos/a/b", "tok")("POST", "/statuses/x", {})).rejects.toMatchObject({ problem: "rate_limited", retryAfterMs: 60_000 });
  });

  it("a server of one's own: https, the guarded transport, the right method and prefix", async () => {
    const seen: unknown[] = [];
    const transport: RawTransport = async (url, headers, init) => {
      seen.push([url.href, headers["PRIVATE-TOKEN"], init?.method, init?.body]);
      return { status: seen.length > 1 ? 429 : 201, retryAfter: "120", body: Buffer.from('{"id":1}') };
    };
    const send = guardedSend("https://git.example.com", "/api/v4", { "PRIVATE-TOKEN": "tok" }, transport);
    expect(await send("PUT", "/projects/a%2Fb/merge_requests/1/notes/2", { body: "x" })).toEqual({ id: 1 });
    expect(seen[0]).toEqual(["https://git.example.com/api/v4/projects/a%2Fb/merge_requests/1/notes/2", "tok", "PUT", '{"body":"x"}']);
    await expect(send("POST", "/x", {})).rejects.toMatchObject({ problem: "rate_limited", retryAfterMs: 120_000 });
    expect(() => guardedSend("http://git.example.com", "", {})).toThrow(ReportError);
  });
});

describe("where a report goes", () => {
  const of = (over: Partial<TargetInput>) => gitTarget({ gitUrl: null, sourceProvider: null, sourceApiUrl: null, hasToken: false, chosen: null, ...over });

  it("through the git source of the app", () => {
    expect(of({ gitUrl: "https://github.com/acme/shop.git", sourceProvider: "github" })).toEqual({ kind: "github", via: "source", owner: "acme", repo: "shop" });
    expect(of({ gitUrl: "git@github.com:acme/shop", sourceProvider: "github" })).toMatchObject({ owner: "acme", repo: "shop" });
    expect(of({ gitUrl: "https://evil.example/github.com/acme/shop", sourceProvider: "github" })).toBe("no_credential");
    expect(of({ gitUrl: "https://git.example.com/sub/acme/shop", sourceProvider: "forgejo", sourceApiUrl: "https://git.example.com/sub" })).toEqual({ kind: "gitea", via: "source", baseUrl: "https://git.example.com/sub", owner: "acme", repo: "shop" });
    expect(of({ gitUrl: "https://other.example/acme/shop", sourceProvider: "gitea", sourceApiUrl: "https://git.example.com" })).toBe("no_credential");
  });

  it("with the app's own token, always to the server the repository is on", () => {
    expect(of({ gitUrl: "https://github.com/acme/shop", hasToken: true })).toMatchObject({ kind: "github", via: "token" });
    expect(of({ gitUrl: "https://gitlab.com/acme/tools/shop.git", hasToken: true, chosen: "gitea" })).toEqual({ kind: "gitlab", via: "token", baseUrl: "https://gitlab.com", project: "acme/tools/shop" });
    expect(of({ gitUrl: "https://codeberg.org/acme/shop", hasToken: true })).toMatchObject({ kind: "gitea", baseUrl: "https://codeberg.org" });
    expect(of({ gitUrl: "https://git.example.com:8443/acme/shop", hasToken: true })).toBe("choose_provider");
    expect(of({ gitUrl: "https://git.example.com:8443/acme/shop", hasToken: true, chosen: "gitlab" })).toMatchObject({ kind: "gitlab", baseUrl: "https://git.example.com:8443" });
    expect(of({ gitUrl: "https://git.example.com/git/acme/shop", hasToken: true, chosen: "gitea" })).toMatchObject({ baseUrl: "https://git.example.com/git", owner: "acme", repo: "shop" });
  });

  it("nowhere without a credential, over ssh with a deploy key, or for a path that is not a repository", () => {
    expect(of({})).toBe("not_git");
    expect(of({ gitUrl: "https://gitlab.com/acme/shop" })).toBe("no_credential");
    expect(of({ gitUrl: "git@gitlab.com:acme/shop.git", hasToken: true })).toBe("no_credential");
    expect(of({ gitUrl: "https://gitlab.com/acme/../shop", hasToken: true })).toBe("no_credential");
  });
});

describe("the words", () => {
  it("a name cannot break out of the comment, and only plain addresses are linked", () => {
    const body = commentBody({ id: "c1", appName: "shop` | @everyone\n<script>", status: "SUCCESS", sha: "b".repeat(40), url: "https://pr-1.example.com", panelUrl: "javascript:alert(1)" });
    expect(body.split("\n")).toEqual([commentMark("c1"), "**Preview of `shop' ' @everyone <script>`**", "", "| | |", "| --- | --- |", "| Status | Ready |", "| Address | <https://pr-1.example.com/> |", "| Commit | `bbbbbbb` |"]);
    expect(commentBody({ id: "c1", appName: "shop", status: null, sha: null, url: "https://x.example", panelUrl: "https://p.example" })).not.toContain("https://");
    expect(commentBody({ id: "c1", appName: "shop", status: "FAILED", sha: null, url: "https://user:pw@x.example", panelUrl: null })).not.toContain("pw");
  });

  it("the panel is linked only by an address that works elsewhere", () => {
    expect(["http://localhost:3001", "http://127.0.0.1", "https://panel.example.com/", undefined, "x"].map(panelBase)).toEqual([null, null, "https://panel.example.com", null, null]);
  });

  it("a status is named after the environment and the app", () => {
    expect([statusContext("shop", "production"), statusContext("shop", null)]).toEqual(["tugra/production/shop", "tugra/shop"]);
  });
});
