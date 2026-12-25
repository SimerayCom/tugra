import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../i18n/provider";
import { api, ApiError } from "../../lib/api";
import type { GitSource } from "../../lib/types";
import { ToastProvider } from "../toast";

const post = vi.fn();
vi.mock("../../lib/github-manifest", async (orig) => ({ ...(await orig<typeof import("../../lib/github-manifest")>()), postManifestToGithub: (...a: unknown[]) => post(...a) }));
const nav = { replace: vi.fn() };
let search = "";
vi.mock("next/navigation", () => ({ useRouter: () => nav, useSearchParams: () => new URLSearchParams(search) }));

import { ConnectGithub } from "./connect-github";
import { GitSourceCard } from "./git-source-card";
import { PemDrop } from "./pem-drop";
import { PushGuide } from "./push-guide";
import { GithubReturn } from "./github-return";

const team = (id: string, name: string, role = "OWNER") => ({ id, name, role });
const src = (over: Partial<GitSource> = {}): GitSource => ({
  id: "g1", name: "acme-deploy", teamId: "t1", provider: "github", kind: "github", appId: "5", appSlug: "acme-deploy", installationId: "10",
  htmlUrl: null, apiUrl: null, hasToken: true, cloneHost: "github.com", createdAt: "2026-11-23T00:00:00Z", canWrite: true, sharedAllTeams: false,
  installations: [{ installationId: "10", accountLogin: "alice", accountType: "User", avatarUrl: "https://avatars.example.com/a" }, { installationId: "20", accountLogin: "acme-inc", accountType: "Organization", avatarUrl: null }],
  webhookUrl: "https://hub.example.com/webhooks/github/g1", hasWebhook: true, ...over,
});

let qc: QueryClient;
beforeEach(() => { qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }); post.mockReset(); nav.replace.mockReset(); search = ""; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={qc}><I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider></QueryClientProvider>);

describe("ConnectGithub", () => {
  it("makes the audience an explicit choice when there are several teams (no silent default)", async () => {
    const start = vi.spyOn(api, "startGithubManifest").mockResolvedValue({ postUrl: "https://github.com/settings/apps/new?state=s", manifest: { name: "x" }, webhookActive: true });
    wrap(<ConnectGithub teams={[team("t1", "Acme"), team("t2", "Beta")]} isOwner={false} />);
    const btn = screen.getByRole("button", { name: "Connect GitHub" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Who can use it"), { target: { value: "t2" } });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(start).toHaveBeenCalledWith({ teamId: "t2", name: undefined, org: undefined, anyAccount: undefined, sharedAllTeams: undefined }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("https://github.com/settings/apps/new?state=s", { name: "x" }));
  });

  it("only the instance owner can pick every team, and nothing is preselected for them", () => {
    wrap(<ConnectGithub teams={[team("t1", "Acme")]} isOwner />);
    const sel = screen.getByLabelText("Who can use it") as HTMLSelectElement;
    expect(sel.value).toBe("");
    expect(Array.from(sel.options).map((o) => o.textContent)).toContain("Every team");
  });

  it("an organization needs a valid name before it can connect", async () => {
    const start = vi.spyOn(api, "startGithubManifest").mockResolvedValue({ postUrl: "https://github.com/organizations/acme-inc/settings/apps/new?state=s", manifest: {}, webhookActive: true });
    wrap(<ConnectGithub teams={[team("t1", "Acme")]} isOwner={false} />);
    const btn = screen.getByRole("button", { name: "Connect GitHub" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false); // one team: preselected, personal account
    fireEvent.change(screen.getByLabelText("GitHub account"), { target: { value: "org" } });
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Organization name"), { target: { value: "-bad" } });
    expect(screen.getByText("Use letters, numbers and single hyphens.")).toBeTruthy();
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Organization name"), { target: { value: "acme-inc" } });
    fireEvent.click(btn);
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ teamId: "t1", org: "acme-inc" })));
  });

  it("explains the auto-filled redirect, setup and webhook URLs in one line each", () => {
    wrap(<ConnectGithub teams={[team("t1", "Acme")]} isOwner={false} />);
    expect(screen.getByText(/^Redirect URL:/)).toBeTruthy();
    expect(screen.getByText(/^Setup URL:/)).toBeTruthy();
    expect(screen.getByText(/^Webhook URL:/)).toBeTruthy();
  });

  it("renders nothing for a user who cannot write in any team", () => {
    const { container } = wrap(<ConnectGithub teams={[team("t1", "Acme", "VIEWER")]} isOwner={false} />);
    expect(container.textContent).toBe("");
  });
});

describe("GitSourceCard", () => {
  it("shows provider, accounts, status, repo count and a searchable repo list; the list loads only when expanded", async () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 3 });
    const list = vi.spyOn(api, "listSourceRepos").mockResolvedValue([
      { fullName: "alice/web", cloneUrl: "u", private: true, defaultBranch: "main" },
      { fullName: "acme-inc/api", cloneUrl: "u", private: false, defaultBranch: "main" },
      { fullName: "acme-inc/docs", cloneUrl: "u", private: false, defaultBranch: "main" },
    ]);
    wrap(<GitSourceCard source={src()} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    expect(screen.getByText("acme-deploy")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("Acme")).toBeTruthy();
    expect(screen.getByText("alice")).toBeTruthy();
    expect(screen.getByText("acme-inc")).toBeTruthy();
    expect(await screen.findByText("3 repositories")).toBeTruthy();
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show repositories" }));
    await waitFor(() => expect(list).toHaveBeenCalledWith("g1"));
    await screen.findByText("alice/web");
    fireEvent.change(screen.getByLabelText("Search repositories"), { target: { value: "DOCS" } });
    expect(screen.getByText("acme-inc/docs")).toBeTruthy();
    expect(screen.queryByText("alice/web")).toBeNull();
    fireEvent.change(screen.getByLabelText("Search repositories"), { target: { value: "zzz" } });
    expect(screen.getByText("No repository matches.")).toBeTruthy();
  });

  it("an App without an installation says so and offers Install; adding an account starts another install", async () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 0 });
    const inst = vi.spyOn(api, "startGithubInstall").mockResolvedValue({ installUrl: "https://evil.example.com/x" });
    wrap(<GitSourceCard source={src({ installationId: null, installations: [] })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    expect(screen.getByText("Needs install")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show repositories" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Install on GitHub" }));
    await waitFor(() => expect(inst).toHaveBeenCalledWith("g1"));
  });

  it("a shared source is labelled for every team and a viewer sees no actions", () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 0 });
    wrap(<GitSourceCard source={src({ sharedAllTeams: true, canWrite: false })} teamName="Other" isOwner={false} onDelete={() => {}} />);
    expect(screen.getByText("All teams")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("an App with no webhook says a push does not deploy yet and a writer can turn push deploys on", async () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 1 });
    const on = vi.spyOn(api, "enableGitSourceWebhook").mockResolvedValue(src());
    wrap(<GitSourceCard source={src({ hasWebhook: false, webhookUrl: null })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    expect(screen.getByText(/A push does not deploy yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on push deploys" }));
    await waitFor(() => expect(on).toHaveBeenCalledWith("g1"));
    cleanup();
    wrap(<GitSourceCard source={src({ hasWebhook: false, webhookUrl: null, canWrite: false })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    expect(screen.queryByRole("button", { name: "Turn on push deploys" })).toBeNull();
  });

  describe("push guide", () => {
    const noPush = () => Object.assign(new ApiError(409, "no push", "github_app_no_push_event", {
      code: "github_app_no_push_event",
      settingsUrl: "https://github.com/settings/apps/acme-deploy",
      permissionsUrl: "https://github.com/settings/apps/acme-deploy/permissions",
      webhookUrl: "https://hub.example.com/webhooks/github/g1",
    }));
    const open = async () => {
      vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 1 });
      wrap(<GitSourceCard source={src({ hasWebhook: false, webhookUrl: null })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "Turn on push deploys" }));
      await screen.findByRole("region", { name: "Let this App send push events" });
    };

    it("opens a step-by-step guide in the card instead of an error, with the links and the exact webhook URL", async () => {
      const on = vi.spyOn(api, "enableGitSourceWebhook").mockRejectedValue(noPush());
      await open();
      expect(on).toHaveBeenCalledTimes(1);
      expect(screen.getAllByRole("listitem").length).toBeGreaterThanOrEqual(4);
      const settings = screen.getByRole("link", { name: /Open the App's settings/ });
      expect(settings.getAttribute("href")).toBe("https://github.com/settings/apps/acme-deploy");
      expect(settings.getAttribute("target")).toBe("_blank");
      expect(screen.getByRole("link", { name: /Open Permissions & events/ }).getAttribute("href")).toBe("https://github.com/settings/apps/acme-deploy/permissions");
      const field = screen.getByLabelText("Webhook URL") as HTMLInputElement;
      expect(field.value).toBe("https://hub.example.com/webhooks/github/g1");
      expect(field.readOnly).toBe(true);
      expect(screen.getByText(/Leave Secret empty/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Turn on push deploys" })).toBeNull();
    });

    it("the copy button puts the webhook URL on the clipboard", async () => {
      vi.spyOn(api, "enableGitSourceWebhook").mockRejectedValue(noPush());
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      await open();
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://hub.example.com/webhooks/github/g1"));
    });

    it("leaving right after a copy leaves no timer behind", async () => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const info = { settingsUrl: null, permissionsUrl: null, webhookUrl: "https://hub.example.com/webhooks/github/g1" };
        const { unmount } = render(<I18nProvider><PushGuide info={info} checking={false} stillMissing={false} onCheck={() => {}} onClose={() => {}} /></I18nProvider>);
        const before = vi.getTimerCount();
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy" })); });
        expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
        expect(vi.getTimerCount()).toBe(before + 1);
        act(() => { vi.advanceTimersByTime(1500); });
        expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy" })); });
        unmount();
        expect(vi.getTimerCount()).toBe(before);
      } finally { vi.useRealTimers(); }
    });

    it("Check again: still missing keeps the guide and says so; success closes it and shows the success state", async () => {
      const on = vi.spyOn(api, "enableGitSourceWebhook").mockRejectedValueOnce(noPush()).mockRejectedValueOnce(noPush()).mockResolvedValueOnce(src());
      await open();
      expect(screen.queryByText(/still reports no Push event/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await screen.findByText(/still reports no Push event/);
      expect(screen.getByRole("region", { name: "Let this App send push events" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(screen.queryByRole("region", { name: "Let this App send push events" })).toBeNull());
      expect(on).toHaveBeenCalledTimes(3);
      expect(screen.getByText(/Push deploys are on/)).toBeTruthy();
    });

    it("any other error keeps the toast and opens no guide", async () => {
      vi.spyOn(api, "enableGitSourceWebhook").mockRejectedValue(new ApiError(400, "github: reading the App failed (HTTP 500)"));
      vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 1 });
      wrap(<GitSourceCard source={src({ hasWebhook: false, webhookUrl: null })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "Turn on push deploys" }));
      await screen.findByText(/reading the App failed/);
      expect(screen.queryByRole("region", { name: "Let this App send push events" })).toBeNull();
    });
  });

  it("warns when the webhook URL is not reachable from the internet", () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 0 });
    wrap(<GitSourceCard source={src({ webhookUrl: "http://localhost:3000/webhooks/github/g1" })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    expect(screen.getByText(/push-to-deploy is off/)).toBeTruthy();
  });
});

describe("GitSourceCard: accounts and the hub reachability warning", () => {
  it("a writer can remove an account (a stale installation) and a viewer cannot", async () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 1 });
    const rm = vi.spyOn(api, "removeGitSourceInstallation").mockResolvedValue(src());
    wrap(<GitSourceCard source={src()} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove acme-inc" }));
    await waitFor(() => expect(rm).toHaveBeenCalledWith("g1", "20"));
    cleanup();
    wrap(<GitSourceCard source={src({ canWrite: false })} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("says when the repository list is shorter than the count", async () => {
    vi.spyOn(api, "getSourceRepoCount").mockResolvedValue({ count: 5 });
    vi.spyOn(api, "listSourceRepos").mockResolvedValue([{ fullName: "alice/web", cloneUrl: "u", private: true, defaultBranch: "main" }]);
    wrap(<GitSourceCard source={src()} teamName="Acme" isOwner={false} onDelete={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Show repositories" }));
    expect(await screen.findByText("Showing 1 of 5 repositories.")).toBeTruthy();
  });

  it("Connect GitHub warns before creating the App when the hub is not reachable, and continues on request", async () => {
    vi.spyOn(api, "startGithubManifest").mockResolvedValue({ postUrl: "https://github.com/settings/apps/new?state=s", manifest: { name: "x" }, webhookActive: false });
    wrap(<ConnectGithub teams={[team("t1", "Acme")]} isOwner={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    expect(await screen.findByText(/cannot send push events/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue to GitHub" }));
    expect(post).toHaveBeenCalledWith("https://github.com/settings/apps/new?state=s", { name: "x" });
  });
});

describe("PemDrop", () => {
  const PEM = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n";
  it("reads a dropped .pem and hands the key up", async () => {
    const onChange = vi.fn();
    wrap(<PemDrop id="k" value="" onChange={onChange} />);
    const zone = screen.getByText("Drop the .pem file here, or choose it").parentElement!;
    const file = new File([PEM], "app.pem", { type: "text/plain" });
    fireEvent.drop(zone, { dataTransfer: { files: [file] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(PEM));
  });

  it("rejects a file that is not a private key", async () => {
    const onChange = vi.fn();
    wrap(<PemDrop id="k" value="" onChange={onChange} />);
    fireEvent.drop(screen.getByText("Drop the .pem file here, or choose it").parentElement!, { dataTransfer: { files: [new File(["hello"], "notes.txt")] } });
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("a pasted key shows a plain label, not a made-up file name", () => {
    wrap(<PemDrop id="k" value={PEM} onChange={() => {}} />);
    expect(screen.getByText("Key loaded")).toBeTruthy();
  });

  it("never prints the key once loaded and can remove it", () => {
    const onChange = vi.fn();
    wrap(<PemDrop id="k" value={PEM} onChange={onChange} />);
    expect(screen.queryByText(/BEGIN PRIVATE KEY/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(onChange).toHaveBeenCalledWith("");
  });
});

describe("GithubReturn", () => {
  it("manifest: completes once with the code and state, then sends the user to install", async () => {
    search = "code=abc&state=st1";
    const complete = vi.spyOn(api, "completeGithubManifest").mockResolvedValue({ source: src(), installUrl: "https://github.com/apps/acme-deploy/installations/new?state=i" });
    const assign = vi.fn();
    Object.defineProperty(window, "location", { value: { ...window.location, assign }, writable: true });
    wrap(<GithubReturn mode="manifest" />);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://github.com/apps/acme-deploy/installations/new?state=i"));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith({ code: "abc", state: "st1" });
  });

  it("install: records the installation and returns to Git Sources", async () => {
    search = "installation_id=555&setup_action=install&state=st2";
    const cap = vi.spyOn(api, "captureGithubInstallation").mockResolvedValue(src());
    wrap(<GithubReturn mode="install" />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/sources"));
    expect(cap).toHaveBeenCalledWith({ state: "st2", installationId: "555" });
  });

  it("an expired or reused link shows a clear error and a way back", async () => {
    search = "code=abc&state=old";
    vi.spyOn(api, "completeGithubManifest").mockRejectedValue(new Error("invalid or expired state — start again"));
    wrap(<GithubReturn mode="manifest" />);
    expect(await screen.findByText(/expired or was already used/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Git Sources" })).toBeTruthy();
  });

  it("a bare visit (nothing from GitHub) does not call the API", () => {
    search = "";
    const complete = vi.spyOn(api, "completeGithubManifest");
    wrap(<GithubReturn mode="manifest" />);
    expect(screen.getByText(/did not send anything back/)).toBeTruthy();
    expect(complete).not.toHaveBeenCalled();
  });
});
