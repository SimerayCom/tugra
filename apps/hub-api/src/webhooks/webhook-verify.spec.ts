import { createHmac } from "node:crypto";
import {
  generateWebhookSecret,
  generateWebhookToken,
  hasSkipMarker,
  parseHeadCommitMessage,
  verifiedGithubPush,
  parseRef,
  refMatchesBranch,
  repoFullName,
  verifyGithubSignature,
  verifyGitlabToken,
  verifyGiteaSignature,
  verifyWebhookRequest,
} from "./webhook-verify";

describe("webhook-verify", () => {
  const secret = "s3cr3t-value";
  const body = JSON.stringify({ ref: "refs/heads/main" });

  describe("verifyGithubSignature", () => {
    const sig =
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

    it("accepts a valid HMAC-SHA256 signature", () => {
      expect(verifyGithubSignature(secret, body, sig)).toBe(true);
    });

    it("rejects a tampered signature", () => {
      expect(verifyGithubSignature(secret, body, sig.slice(0, -1) + "0")).toBe(
        false,
      );
    });

    it("rejects a signature made with the wrong secret", () => {
      const bad =
        "sha256=" + createHmac("sha256", "other").update(body).digest("hex");
      expect(verifyGithubSignature(secret, body, bad)).toBe(false);
    });

    it("rejects missing or malformed headers", () => {
      expect(verifyGithubSignature(secret, body, undefined)).toBe(false);
      expect(verifyGithubSignature(secret, body, "deadbeef")).toBe(false);
    });
  });

  describe("verifyGiteaSignature", () => {
    // Gitea/Forgejo: same HMAC-SHA256 digest as GitHub but hex, no `sha256=` prefix.
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    it("accepts a valid hex HMAC and rejects tampered/wrong-secret/missing", () => {
      expect(verifyGiteaSignature(secret, body, sig)).toBe(true);
      expect(verifyGiteaSignature(secret, body, sig.slice(0, -1) + "0")).toBe(false);
      expect(verifyGiteaSignature(secret, body, createHmac("sha256", "other").update(body).digest("hex"))).toBe(false);
      expect(verifyGiteaSignature(secret, body, undefined)).toBe(false);
      expect(verifyGiteaSignature(secret, body, `sha256=${sig}`)).toBe(false); // prefix is NOT accepted here
    });
  });

  describe("verifyGitlabToken", () => {
    it("accepts the exact secret", () => {
      expect(verifyGitlabToken(secret, secret)).toBe(true);
    });

    it("rejects a wrong or missing token", () => {
      expect(verifyGitlabToken(secret, "nope")).toBe(false);
      expect(verifyGitlabToken(secret, undefined)).toBe(false);
    });
  });

  describe("parseRef", () => {
    it("returns the ref string", () => {
      expect(parseRef({ ref: "refs/heads/dev" })).toBe("refs/heads/dev");
    });

    it("returns null when absent or non-string", () => {
      expect(parseRef({})).toBeNull();
      expect(parseRef({ ref: 1 })).toBeNull();
      expect(parseRef(null)).toBeNull();
    });

    it("normalizes a Bitbucket push (push.changes[].new branch) to refs/heads/<branch>", () => {
      expect(parseRef({ push: { changes: [{ new: { type: "branch", name: "main" } }] } })).toBe("refs/heads/main");
      // a tag change (not a branch) is ignored; falls through to null
      expect(parseRef({ push: { changes: [{ new: { type: "tag", name: "v1" } }] } })).toBeNull();
      expect(parseRef({ push: { changes: [] } })).toBeNull();
    });
  });

  describe("refMatchesBranch", () => {
    it("matches refs/heads/<branch>", () => {
      expect(refMatchesBranch("refs/heads/main", "main")).toBe(true);
    });

    it("does not match a different branch", () => {
      expect(refMatchesBranch("refs/heads/other", "main")).toBe(false);
    });

    it("does not match a null ref (e.g. a ping event)", () => {
      expect(refMatchesBranch(null, "main")).toBe(false);
    });
  });

  describe("verifyWebhookRequest", () => {
    const hex = createHmac("sha256", secret).update(body).digest("hex");
    it("accepts each single valid scheme", () => {
      expect(verifyWebhookRequest(secret, { "x-hub-signature-256": `sha256=${hex}` }, body)).toBe(true);
      expect(verifyWebhookRequest(secret, { "x-hub-signature": `sha256=${hex}` }, body)).toBe(true); // Bitbucket
      expect(verifyWebhookRequest(secret, { "x-gitlab-token": secret }, body)).toBe(true);
      expect(verifyWebhookRequest(secret, { "x-gitea-signature": hex }, body)).toBe(true);
      expect(verifyWebhookRequest(secret, { "x-forgejo-signature": hex }, body)).toBe(true);
    });
    it("accepts a bad sha1-only X-Hub-Signature next to a valid X-Gitea-Signature", () => {
      expect(verifyWebhookRequest(secret, { "x-hub-signature": "sha1=deadbeef", "x-gitea-signature": hex }, body)).toBe(true);
    });
    it("accepts a valid GitLab token next to a bad signature header", () => {
      expect(verifyWebhookRequest(secret, { "x-gitlab-token": secret, "x-hub-signature-256": "sha256=00" }, body)).toBe(true);
    });
    it("rejects a bad GitHub-style header only, a tampered body and no headers", () => {
      expect(verifyWebhookRequest(secret, { "x-hub-signature-256": "sha256=00" }, body)).toBe(false);
      expect(verifyWebhookRequest(secret, { "x-hub-signature": "sha1=deadbeef" }, body)).toBe(false);
      expect(verifyWebhookRequest(secret, { "x-gitea-signature": hex }, body + " ")).toBe(false);
      expect(verifyWebhookRequest(secret, {}, body)).toBe(false);
    });
  });

  describe("parseHeadCommitMessage", () => {
    it("reads GitHub head_commit.message", () => {
      expect(parseHeadCommitMessage({ head_commit: { message: "fix bug" } })).toBe("fix bug");
    });
    it("reads the last GitLab commit message", () => {
      expect(
        parseHeadCommitMessage({ commits: [{ message: "a" }, { message: "head" }] }),
      ).toBe("head");
    });
    it("returns null when no message present", () => {
      expect(parseHeadCommitMessage({ ref: "refs/heads/main" })).toBeNull();
      expect(parseHeadCommitMessage(null)).toBeNull();
    });
  });

  describe("hasSkipMarker", () => {
    it("detects the standard skip markers (case-insensitive)", () => {
      for (const m of ["[skip ci]", "[ci skip]", "[SKIP CD]", "[cd skip]", "[skip deploy]", "[no deploy]"]) {
        expect(hasSkipMarker(`chore: release ${m}`)).toBe(true);
      }
    });
    it("ignores normal messages and empty input", () => {
      expect(hasSkipMarker("feat: add skipping logic")).toBe(false);
      expect(hasSkipMarker(null)).toBe(false);
    });
  });

  describe("token generation", () => {
    it("produces a prefixed, unique webhook token", () => {
      const a = generateWebhookToken();
      const b = generateWebhookToken();
      expect(a).toMatch(/^tugra_wh_/);
      expect(a).not.toBe(b);
    });

    it("produces a non-empty secret", () => {
      expect(generateWebhookSecret().length).toBeGreaterThan(20);
    });
  });

  describe("repoFullName", () => {
    it("extracts owner/repo from https, scheme-with-token, ssh and bare forms", () => {
      expect(repoFullName("https://github.com/acme/app.git")).toBe("acme/app");
      expect(repoFullName("https://github.com/acme/app")).toBe("acme/app");
      expect(repoFullName("https://github.com/Acme/App/")).toBe("acme/app");
      expect(repoFullName("https://x-access-token@github.com/acme/app.git")).toBe("acme/app");
      expect(repoFullName("git@github.com:acme/app.git")).toBe("acme/app");
      expect(repoFullName("acme/app")).toBe("acme/app");
      expect(repoFullName(null)).toBeNull();
      expect(repoFullName("")).toBeNull();
      expect(repoFullName("https://github.com/acme")).toBeNull();
    });

    it("matches EXACTLY — the old substring bug (acme/app vs acme/app-2) is gone", () => {
      const push = "acme/app";
      // the buggy substring check matched all of these; exact match accepts only the first
      expect(repoFullName("https://github.com/acme/app.git") === push).toBe(true);
      expect(repoFullName("https://github.com/acme/app-2.git") === push).toBe(false);
      expect(repoFullName("https://github.com/acme/application.git") === push).toBe(false);
      expect(repoFullName("https://github.com/evil/acme-app.git") === push).toBe(false);
    });
  });

  describe("verifiedGithubPush", () => {
    const C = "c".repeat(40);
    const T = "d".repeat(40);
    const headers = { "x-github-event": "push" };
    const payload = (over: Record<string, unknown> = {}) => ({
      ref: "refs/heads/main",
      after: C,
      repository: { full_name: "Acme/Web" },
      head_commit: { id: C, tree_id: T },
      ...over,
    });
    const ok: { githubSigVerified: boolean; headers: Record<string, string>; gitUrl: string | null; gitBranch: string | null } = { githubSigVerified: true, headers, gitUrl: "https://github.com/acme/web.git", gitBranch: "main" };

    it("accepts a verified GitHub push of the configured branch of the configured repository (ids lowercased)", () => {
      expect(verifiedGithubPush({ ...ok, payload: payload() })).toEqual({ commit: C, tree: T });
      expect(verifiedGithubPush({ ...ok, gitUrl: "git@github.com:acme/web.git", payload: payload({ after: C.toUpperCase(), head_commit: { id: C.toUpperCase(), tree_id: T.toUpperCase() } }) })).toEqual({ commit: C, tree: T });
      expect(verifiedGithubPush({ ...ok, gitUrl: "https://x-access-token@github.com/acme/web", payload: payload() })).toEqual({ commit: C, tree: T });
    });

    it("answers null (the push deploys) whenever one claim is missing or does not match", () => {
      const bad = (over: Partial<typeof ok> & { payload?: unknown; pinned?: boolean }) => verifiedGithubPush({ ...ok, payload: payload(), ...over } as never);
      expect(bad({ githubSigVerified: false })).toBeNull(); // another scheme verified (Gitea, GitLab token…)
      expect(bad({ headers: {} })).toBeNull(); // no x-github-event
      expect(bad({ headers: { "x-github-event": "ping" } })).toBeNull();
      expect(bad({ headers: { "x-github-event": "push", "x-gitea-event": "push" } })).toBeNull(); // Gitea sends GitHub-style headers too
      expect(bad({ headers: { "x-github-event": "push", "x-gitlab-event": "Push Hook" } })).toBeNull();
      expect(bad({ gitUrl: "https://gitlab.com/acme/web.git" })).toBeNull(); // not a github.com repository
      expect(bad({ gitUrl: "https://evil.example/github.com/acme/web.git" })).toBeNull();
      expect(bad({ gitUrl: null })).toBeNull();
      expect(bad({ payload: payload({ repository: { full_name: "acme/web-2" } }) })).toBeNull(); // the hook is for another repository
      expect(bad({ payload: payload({ repository: {} }) })).toBeNull();
      expect(bad({ payload: payload({ ref: "refs/heads/feature" }) })).toBeNull();
      expect(bad({ gitBranch: "release" })).toBeNull();
      expect(bad({ gitBranch: null })).toBeNull();
      expect(bad({ payload: payload({ deleted: true }) })).toBeNull();
      expect(bad({ payload: payload({ after: "e".repeat(40) }) })).toBeNull(); // head_commit.id is not the pushed `after`
      expect(bad({ payload: payload({ after: undefined }) })).toBeNull();
      expect(bad({ payload: payload({ head_commit: { id: C } }) })).toBeNull(); // no tree id (older GitHub Enterprise)
      expect(bad({ payload: payload({ head_commit: { id: C, tree_id: "abc" } }) })).toBeNull();
      expect(bad({ payload: payload({ head_commit: { id: "abc", tree_id: T }, after: "abc" }) })).toBeNull(); // not a full id
      expect(bad({ pinned: true })).toBeNull(); // the app deploys a pinned commit, not the head
      expect(bad({ payload: null })).toBeNull();
      expect(bad({ payload: "x" })).toBeNull();
    });
  });
});
