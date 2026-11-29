import { ApplicationsService } from "../applications/applications.service";
import { generateEd25519DeployKey } from "../git-sources/ssh-keygen";
import { ImportExecutorService } from "./import-executor.service";
import type { ImportSource } from "./import-source";
import type { ForeignApp } from "./foreign-fleet";
import { CoolifySource } from "./sources/coolify.source";
import { coolifyWebhookSecret } from "./sources/coolify-map";

describe("push-to-deploy keeps what the repository trusts", () => {
  describe("the manual webhook secret of the repository's host", () => {
    it("picks the endpoint the repository's host pushes to", () => {
      const all = { manual_webhook_secret_github: "gh-secret-1", manual_webhook_secret_gitlab: "gl-secret-1", manual_webhook_secret_gitea: "gt-secret-1" };
      expect(coolifyWebhookSecret({ ...all, git_repository: "acme/web" })).toBe("gh-secret-1");
      expect(coolifyWebhookSecret({ ...all, git_repository: "git@gitlab.example.com:acme/web.git" })).toBe("gl-secret-1");
      expect(coolifyWebhookSecret({ ...all, git_repository: "https://git.example.org/acme/web" })).toBe("gt-secret-1");
    });

    it("a host whose secret is not set takes the only one set; none or several unknown is nothing", () => {
      expect(coolifyWebhookSecret({ manual_webhook_secret_gitlab: "gl-secret-1", git_repository: "https://github.com/acme/web" })).toBe("gl-secret-1");
      expect(coolifyWebhookSecret({ git_repository: "acme/web" })).toBeUndefined();
      expect(coolifyWebhookSecret({ manual_webhook_secret_gitlab: "a-secret-1", manual_webhook_secret_bitbucket: "b-secret-1", git_repository: "https://github.com/acme/web" })).toBeUndefined();
    });

    it("the Coolify source answers it from the app row (a read:sensitive token or the sealed read); none is nothing", async () => {
      const get = jest.fn(async () => ({ uuid: "app-web", git_repository: "acme/web", manual_webhook_secret_github: "gh-secret-1" }));
      const src = new CoolifySource({ get } as never);
      await expect(src.fetchPushCredentials("app-web")).resolves.toEqual({ webhookSecret: "gh-secret-1" });
      get.mockResolvedValueOnce({ uuid: "app-web", git_repository: "acme/web" } as never);
      await expect(src.fetchPushCredentials("app-web")).resolves.toBeUndefined();
    });
  });

  describe("the app keeps them (encrypted, never in an audit row)", () => {
    function appsWith(app: { source: string; gitUrl: string | null }) {
      const svc = Object.create(ApplicationsService.prototype) as ApplicationsService;
      const update = jest.fn().mockResolvedValue({});
      const log = jest.fn().mockResolvedValue(undefined);
      Object.assign(svc, {
        prisma: { application: { update } },
        audit: { log },
        crypto: { encrypt: (v: string) => `enc(${v.length})` },
        requireWrite: jest.fn().mockResolvedValue({ id: "a1", ...app }),
      });
      return { svc, update, log };
    }

    it("an SSH repository clones with the source's key, and the webhook signs with the source's secret", async () => {
      const m = appsWith({ source: "GIT", gitUrl: "git@github.com:acme/web.git" });
      const key = generateEd25519DeployKey();
      const r = await m.svc.adoptPushCredentials("u1", "a1", { webhookSecret: "gh-secret-1", deployKey: key.privateKeyOpenSsh });
      expect(r.webhookSecret).toBe(true);
      expect(r.deployKey?.publicKey).toBe(key.publicKey.split(" ").slice(0, 2).join(" "));
      const data = m.update.mock.calls[0][0].data;
      expect(data).toEqual({ webhookSecret: "enc(11)", gitSshKeyEnc: `enc(${key.privateKeyOpenSsh.length})`, gitSshPublicKey: r.deployKey!.publicKey });
      expect(JSON.stringify(m.log.mock.calls)).not.toContain("gh-secret-1");
      expect(m.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.push_credentials.carried", meta: { webhookSecret: true, deployKey: true } }));
    });

    it("an https repository keeps no key; a key that does not parse or a too-short secret changes nothing", async () => {
      const m = appsWith({ source: "GIT", gitUrl: "https://github.com/acme/web" });
      await expect(m.svc.adoptPushCredentials("u1", "a1", { webhookSecret: "short", deployKey: generateEd25519DeployKey().privateKeyOpenSsh })).resolves.toEqual({ webhookSecret: false, deployKey: null });
      expect(m.update).not.toHaveBeenCalled();
    });
  });

  describe("the import carries them on a git app, and says the key is already on the repository", () => {
    function exec(adopt = jest.fn(async () => ({ webhookSecret: true, deployKey: { publicKey: "ssh-ed25519 AAAA", fingerprint: "SHA256:x", privateKeyOpenSsh: "k" } }))) {
      const svc = new ImportExecutorService({} as never, {} as never, {} as never, {} as never, {} as never, { adoptPushCredentials: adopt } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
      const carry = (app: Partial<ForeignApp>, source: Partial<ImportSource>) =>
        (svc as unknown as { carryPushCredentials: (u: string, id: string, a: Partial<ForeignApp>, s: Partial<ImportSource>) => Promise<{ webhookSecret: boolean; deployKey: boolean }> }).carryPushCredentials("u1", "a1", app, source);
      return { svc, adopt, carry };
    }

    it("hands the source's values to the app, and only for a git app", async () => {
      const m = exec();
      const fetchPushCredentials = jest.fn(async () => ({ webhookSecret: "gh-secret-1", deployKey: "KEY" }));
      await expect(m.carry({ sourceRef: "app-web", git: { url: "git@github.com:acme/web.git" } as never }, { fetchPushCredentials })).resolves.toEqual({ webhookSecret: true, deployKey: true });
      expect(m.adopt).toHaveBeenCalledWith("u1", "a1", { webhookSecret: "gh-secret-1", deployKey: "KEY" });
      await expect(m.carry({ sourceRef: "app-img" }, { fetchPushCredentials })).resolves.toEqual({ webhookSecret: false, deployKey: false });
      expect(fetchPushCredentials).toHaveBeenCalledTimes(1);
    });

    it("a read that fails is no failed app: push-to-deploy just needs the owner as before", async () => {
      const m = exec();
      await expect(m.carry({ sourceRef: "app-web", git: { url: "acme/web" } as never }, { fetchPushCredentials: async () => Promise.reject(new Error("sealed read failed")) })).resolves.toEqual({ webhookSecret: false, deployKey: false });
      expect(m.adopt).not.toHaveBeenCalled();
    });

    it("an SSH app whose key was kept is not told to add a new key", async () => {
      const prisma = { application: { findUnique: jest.fn(async () => ({ gitSshPublicKey: "ssh-ed25519 AAAA" })) } };
      const svc = new ImportExecutorService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
      const outcome = (carried: boolean) =>
        (svc as unknown as { gitOutcome: (id: string, l: unknown, c: boolean) => Promise<{ result: Record<string, unknown>; note: string }> }).gitOutcome("a1", { itemRef: "app:s:r", name: "web", repo: null, status: "ssh_deploy_key", reason: "" }, carried);
      const kept = await outcome(true);
      expect(kept.result.deployKeyCarried).toBe(true);
      expect(kept.note).toMatch(/already on the repository/);
      expect((await outcome(false)).note).toMatch(/add this PUBLIC key/);
    });
  });
});
