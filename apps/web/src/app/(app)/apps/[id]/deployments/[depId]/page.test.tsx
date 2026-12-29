import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../../../i18n/provider";
import { ConfirmProvider } from "../../../../../../components/confirm";
import { ApiError, api } from "../../../../../../lib/api";
import type { AnalysisPreview, Application, DeploymentDetail, DeploymentFailure } from "../../../../../../lib/types";
import DeploymentDetailPage from "./page";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "app1", depId: "d2" }), useRouter: () => ({ push: nav.push }) }));
vi.mock("../../../../../../components/toast", () => ({ useToast: () => vi.fn() }));

afterEach(cleanup);
let qc: QueryClient;
const wrap = () =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>
          <DeploymentDetailPage />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

const app = { id: "app1", name: "shop", canWrite: true, gitUrl: "https://github.com/acme/shop.git", source: "GIT" } as unknown as Application;
const dep = (over: Partial<DeploymentDetail> = {}): DeploymentDetail => ({
  id: "d2",
  appId: "app1",
  status: "SUCCESS",
  kind: "DEPLOY",
  logs: "Cloning…\nTUGRA_COMMIT=abc1234def\nTUGRA_ROLLOUT: healthy\nUp\n",
  exitCode: 0,
  imageTag: "tugra_app1:d2",
  registryImage: null,
  imageDigest: null,
  rollbackable: true,
  durationMs: 8000,
  trigger: "webhook",
  commitSha: "abc1234def5678",
  commitMessage: "fix checkout",
  configChanges: [{ field: "memoryMb", kind: "changed", before: "256", after: "512" }],
  createdAt: "2026-11-14T10:00:00.000Z",
  startedAt: "2026-11-14T10:00:02.000Z",
  noCache: false,
  rollout: "healthy",
  hasLogs: true,
  diffBase: { id: "d1", createdAt: "2026-11-13T09:00:00.000Z" },
  isCurrent: true,
  cancellable: false,
  finishedAt: "2026-11-14T10:00:10.000Z",
  actor: { kind: "webhook", name: null },
  note: null,
  ...over,
});

const failure = (over: Partial<DeploymentFailure> = {}): DeploymentFailure => ({ code: null, certain: false, detail: null, variable: null, excerpt: [], serving: "previous", rollback: null, noRollback: "serving", ...over });

const aiPreview = (over: Partial<AnalysisPreview> = {}): AnalysisPreview => ({ provider: "Anthropic", model: "some-model", text: "npm ERR! TOKEN=••••", cut: false, digest: "a".repeat(64), ...over });

describe("DeploymentDetailPage", () => {
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    vi.spyOn(api, "getApp").mockResolvedValue(app);
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep());
    vi.spyOn(api, "cancelDeployment").mockResolvedValue({} as never);
    vi.spyOn(api, "rollbackApp").mockResolvedValue({ id: "d9", status: "RUNNING" } as never);
    nav.push.mockClear();
    vi.spyOn(api, "analyzeDeployment").mockResolvedValue({ analysis: "the build ran out of memory" });
    vi.spyOn(api, "getAnalysisPreview").mockResolvedValue(aiPreview());
    vi.spyOn(api, "getDeploymentFailure").mockResolvedValue(failure());
    vi.spyOn(api, "deployApp").mockResolvedValue({ id: "d10" } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("lazy-loads ONE deployment and shows timeline, actor, commit link, config diff, rollout chip and the full log", async () => {
    wrap();
    expect(await screen.findByText("fix checkout")).toBeTruthy();
    expect(api.getDeployment).toHaveBeenCalledWith("app1", "d2");
    // timeline: three steps; total, queue wait and run time as separate facts
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.getByText("Finished")).toBeTruthy();
    const fact = (label: string) => screen.getByText(label, { exact: true }).nextElementSibling?.textContent;
    expect(fact("Total time")).toBe("10s");
    expect(fact("In the queue")).toBe("2s");
    expect(fact("Running")).toBe("8s");
    expect(screen.queryByText("Building the image")).toBeNull(); // nothing says when the build was over
    // actor + trigger
    expect(screen.getByText("Git webhook")).toBeTruthy();
    // commit links to the repo's commit page (https only, via gitWebUrls)
    const link = screen.getByTitle("Open commit") as HTMLAnchorElement;
    expect(link.href).toBe("https://github.com/acme/shop/commit/abc1234def5678");
    // config diff against the stated base
    expect(screen.getByText(/Compared with the deployment of/)).toBeTruthy();
    expect(screen.getByText("memoryMb")).toBeTruthy();
    // hub-parsed rollout chip + current-version badge
    expect(screen.getByText("Healthy")).toBeTruthy();
    expect(screen.getByText("Current version")).toBeTruthy();
    // full log in the terminal pane (raw by default), markers hidden only when Cleaned is chosen
    expect(screen.getByText(/TUGRA_COMMIT=abc1234def/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cleaned" }));
    expect(screen.queryByText(/TUGRA_COMMIT=/)).toBeNull();
    // the current version offers no rollback; a SUCCESS offers no AI analysis
    expect(screen.queryByRole("button", { name: "Roll back to this version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Analyze with AI" })).toBeNull();
  });

  it("says how long the image build and the switch took", async () => {
    const d = dep();
    vi.spyOn(api, "getDeployment").mockResolvedValue({ ...d, buildFinishedAt: new Date(Date.parse(d.startedAt!) + 6000).toISOString() });
    wrap();
    expect(await screen.findByText("Image built")).toBeTruthy();
    const fact = (label: string) => screen.getByText(label, { exact: true }).nextElementSibling?.textContent;
    expect(fact("Building the image")).toBe("6s");
    expect(fact("Starting and switching")).toBe("2s");
  });

  it("a deploy nothing was asked of is shown as not verified, with the way to a health check", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ rollout: "unverified" }));
    wrap();
    expect(await screen.findByText("Not verified")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set up a health check" }).getAttribute("href")).toContain("?section=health-resources");
  });

  it("shows the size of the image, packed and unpacked, and why an earlier one cannot be compared", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ imageBytes: 1024 ** 3, imageContentBytes: 256 * 1024 ** 2, imageEngine: "29.1.3/containerd", imageBefore: { imageBytes: 206e6, imageEngine: null } }));
    wrap();
    expect(await screen.findByText("1.0 GB unpacked")).toBeTruthy();
    expect(screen.getByText("256 MB compressed, 1.3 GB on the server's disk")).toBeTruthy();
    expect(screen.getByText(/Do not compare it with earlier deployments/)).toBeTruthy();
  });

  it("shows where the time went, and nothing for a deployment that was not measured", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ stageTimings: { v: 1, ms: { build: 62000, soak: 30000 }, build: { steps: 5, cached: 3, installMs: 40000, exportMs: null } } }));
    const { unmount } = wrap();
    const list = await screen.findByRole("list", { name: "Time per stage" });
    expect(list.textContent).toContain("Building the image1m 2s");
    expect(list.textContent).toContain("3 of 5 steps from the cache · packages 40s");
    expect(list.textContent).toContain("Watching the new version30s");
    expect(list.textContent).not.toContain("Pulling images");
    unmount();
    qc.clear();
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep());
    wrap();
    expect(await screen.findByText("fix checkout")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Time per stage" })).toBeNull();
  });

  it("renders env flag changes with a readable label and token chips, and a build-env change with the secret placeholder", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(
      dep({
        configChanges: [
          { field: "envFlags.PEM_KEY", kind: "changed", before: "multiline", after: "literal+multiline" },
          { field: "buildEnv.API_URL", kind: "changed", before: "•••", after: "•••" },
        ],
      }),
    );
    wrap();
    expect(await screen.findByText("PEM_KEY options")).toBeTruthy();
    expect(screen.getByText(/multiline → literal\+multiline/)).toBeTruthy();
    expect(screen.getByText("buildEnv.API_URL")).toBeTruthy();
  });

  it("an older rollbackable deploy offers Roll back (confirm → api.rollbackApp); a FAILED one offers AI analysis, sends it after its preview was read, and shows the result", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ isCurrent: false, status: "FAILED", exitCode: 1, rollbackable: false }));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Analyze with AI" }));
    // the first press only shows what would leave, and to whom
    expect((await screen.findByRole("region", { name: "What Anthropic would get" })).textContent).toContain("npm ERR! TOKEN=••••");
    expect(screen.getByText(/goes to Anthropic \(some-model\)/)).toBeTruthy();
    expect(screen.queryByText(/only its end is sent/)).toBeNull();
    expect(screen.getAllByRole("button").filter((b) => b.dataset.variant === "primary")).toHaveLength(1);
    expect(api.analyzeDeployment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send to Anthropic" }));
    expect(await screen.findByText("the build ran out of memory")).toBeTruthy();
    expect(api.analyzeDeployment).toHaveBeenCalledWith("app1", "d2", "a".repeat(64));
    expect(screen.queryByRole("button", { name: "Send to Anthropic" })).toBeNull();
    cleanup();
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ isCurrent: false }));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Roll back to this version" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(api.rollbackApp).toHaveBeenCalledWith("app1", "d2"));
    // the rollback is a NEW deployment → navigate to it
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/apps/app1/deployments/d9"));
  });

  it("an AI analysis can be left without sending, and a preview that is out of date is shown again instead of sent", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ isCurrent: false, status: "FAILED", exitCode: 1, rollbackable: false }));
    wrap();
    const open = await screen.findByRole("button", { name: "Analyze with AI" });
    fireEvent.click(open);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send to Anthropic" })).toBeNull());
    expect(api.analyzeDeployment).not.toHaveBeenCalled();

    fireEvent.click(open);
    const send = await screen.findByRole("button", { name: "Send to Anthropic" });
    vi.spyOn(api, "analyzeDeployment").mockRejectedValueOnce(new ApiError(409, "changed", "analysis_preview_changed"));
    vi.spyOn(api, "getAnalysisPreview").mockResolvedValue(aiPreview({ text: "a newer end", cut: true, digest: "b".repeat(64) }));
    fireEvent.click(send);
    expect(await screen.findByText("a newer end")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("nothing was sent");
    expect(screen.getByText(/only its end is sent/)).toBeTruthy();
    expect(screen.queryByText("Analysis failed")).toBeNull();

    vi.spyOn(api, "analyzeDeployment").mockResolvedValue({ analysis: "out of disk" });
    fireEvent.click(screen.getByRole("button", { name: "Send to Anthropic" }));
    expect(await screen.findByText("out of disk")).toBeTruthy();
    expect(api.analyzeDeployment).toHaveBeenLastCalledWith("app1", "d2", "b".repeat(64));
  });

  it("an analysis that cannot be prepared says why and offers nothing to send", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ isCurrent: false, status: "FAILED", exitCode: 1, rollbackable: false }));
    vi.spyOn(api, "getAnalysisPreview").mockRejectedValue(new ApiError(503, "AI analysis is not configured"));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Analyze with AI" }));
    expect(await screen.findByText("AI analysis is not configured")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
  });

  it("a FAILED deploy is explained above its log: the cause, its line, one primary button that fixes it, and a jump to the line", async () => {
    const logs = ["Cloning", "TUGRA: nothing in the new version listens on port 3000; it listens on: 8080", "bye"].join("\n");
    vi.spyOn(api, "getApp").mockResolvedValue({ ...app, serverId: "s1", isPreview: false } as unknown as Application);
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "FAILED", exitCode: 1, isCurrent: false, rollbackable: false, logs }));
    vi.spyOn(api, "getDeploymentFailure").mockResolvedValue(
      failure({ code: "port_problem", certain: true, detail: "port_other", excerpt: [{ line: 2, text: logs.split("\n")[1] }], serving: "down", rollback: { id: "d0", commitSha: "0123456789", createdAt: "2026-11-13T09:00:00.000Z" }, noRollback: null }),
    );
    wrap();
    const box = await screen.findByRole("region", { name: "Why this deployment failed" });
    expect(box.textContent).toContain("The app listens on another port than the one set here.");
    expect(box.textContent).toContain("The app is down.");
    const log = screen.getByRole("region", { name: "Build log" });
    expect(box.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // one primary button in the whole page
    const primary = screen.getAllByRole("button").filter((b) => b.dataset.variant === "primary");
    expect(primary.map((b) => b.textContent)).toEqual(["Change port"]);
    fireEvent.click(primary[0]);
    expect(nav.push).toHaveBeenCalledWith("/apps/app1?section=domains");
    // the raw log is unchanged and the line is pointed out in it
    fireEvent.click(screen.getByRole("button", { name: "Jump to line 2" }));
    await waitFor(() => expect((log.children[1] as HTMLElement).style.background).not.toBe(""));
    expect(log.textContent).toBe(logs);
    fireEvent.click(screen.getByRole("button", { name: "Roll back to 0123456" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(api.rollbackApp).toHaveBeenCalledWith("app1", "d0"));
  });

  it("an unknown cause is said to be unknown, Redeploy is the primary button, and why there is no rollback is written", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "FAILED", exitCode: 1, isCurrent: false, rollbackable: false }));
    vi.spyOn(api, "getDeploymentFailure").mockResolvedValue(failure({ serving: "down", noRollback: "image_gone" }));
    wrap();
    expect(await screen.findByText("We could not tell why this failed")).toBeTruthy();
    expect(screen.getByText(/image is no longer kept/)).toBeTruthy();
    const primary = screen.getAllByRole("button").filter((b) => b.dataset.variant === "primary");
    expect(primary.map((b) => b.textContent)).toEqual(["Redeploy"]);
    fireEvent.click(primary[0]);
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/apps/app1/deployments/d10"));
  });

  it("while the cause is looked for that is said, and an offline server is named as the reason nobody can look", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "FAILED", exitCode: 1, isCurrent: false, rollbackable: false }));
    let answer: (f: DeploymentFailure) => void = () => undefined;
    vi.spyOn(api, "getDeploymentFailure").mockReturnValue(new Promise((r) => { answer = r; }));
    wrap();
    expect(await screen.findByText("Looking for the cause…")).toBeTruthy();
    answer(failure({ serving: "offline", noRollback: "no_earlier" }));
    expect(await screen.findByText("The server is offline, so we cannot check. This is updated when it is back.")).toBeTruthy();
    expect(screen.queryByText("Looking for the cause…")).toBeNull();
  });

  it("a cause that could not be loaded is not called unknown: it can be asked for again", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "FAILED", exitCode: 1, isCurrent: false, rollbackable: false }));
    const get = vi.spyOn(api, "getDeploymentFailure").mockRejectedValue(new ApiError(500, "x"));
    wrap();
    expect(await screen.findByText("The cause could not be loaded.", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText("We could not tell why this failed")).toBeNull();
    expect(screen.getAllByRole("button").filter((b) => b.dataset.variant === "primary").map((b) => b.textContent)).toEqual(["Redeploy"]);
    get.mockResolvedValue(failure({ code: "missing_env", certain: false, variable: "SESSION_SECRET" }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Probably: The variable SESSION_SECRET is not set.")).toBeTruthy();
  });

  it("a cause the log only points at is called probable", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "FAILED", exitCode: 1, isCurrent: false, rollbackable: false }));
    vi.spyOn(api, "getDeploymentFailure").mockResolvedValue(failure({ code: "missing_env", certain: false, variable: "SESSION_SECRET" }));
    wrap();
    expect(await screen.findByText("Probably: The variable SESSION_SECRET is not set.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit variables" })).toBeTruthy();
  });

  it("a pre-move deploy that only has a local tag on the app's previous server shows Roll back DISABLED with the reason", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ isCurrent: false, rollbackable: false, rollbackPredatesMove: true, runServerId: "s0" }));
    wrap();
    const btn = (await screen.findByRole("button", { name: "Roll back to this version" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/ran on the app's previous server/);
    fireEvent.click(btn);
    expect(api.rollbackApp).not.toHaveBeenCalled();
  });

  it("rollback is paused (disabled with the reason) while the app is being moved", async () => {
    vi.spyOn(api, "getApp").mockResolvedValue({ ...app, move: { id: "mv1", phase: "TRANSFERRING" } } as Application);
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ isCurrent: false }));
    wrap();
    const btn = (await screen.findByRole("button", { name: "Roll back to this version" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/being moved to another server/);
  });

  it("a deploy triggered by an app move is labelled 'App move'", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ trigger: "move", actor: { kind: "user", name: "Ömer" } }));
    wrap();
    expect(await screen.findByText("App move")).toBeTruthy();
  });

  it("a RUNNING deploy whose live stream has nothing to follow (hub restarted / recovering) says so instead of claiming to follow", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: false, body: null } as unknown as Response);
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "RUNNING", exitCode: null, durationMs: null, finishedAt: null, logs: null, hasLogs: false, rollbackable: false, isCurrent: false, cancellable: true, rollout: null, note: "recovering" }));
    wrap();
    expect(await screen.findAllByText(/No live log is available for this run/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/Live — following the build/)).toBeNull());
    expect(screen.getByText(/hub lost its connection to the agent/)).toBeTruthy();
  });

  it("a failed background poll keeps the loaded view (no ErrorState flash while a deploy is running)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: false, body: null } as unknown as Response);
    const running = dep({ status: "RUNNING", exitCode: null, durationMs: null, finishedAt: null, logs: null, hasLogs: false, rollbackable: false, isCurrent: false, cancellable: true, rollout: null });
    vi.spyOn(api, "getDeployment").mockResolvedValueOnce(running).mockRejectedValue(new ApiError(502, "hub restarting"));
    wrap();
    expect(await screen.findByRole("button", { name: "Cancel deploy" })).toBeTruthy();
    await qc.refetchQueries({ queryKey: ["deployment", "app1", "d2"] }).catch(() => undefined);
    await waitFor(() => expect(api.getDeployment).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Cancel deploy" })).toBeTruthy(); // still the detail view
    expect(screen.queryByText("Something went wrong")).toBeNull();
  });

  it("an interrupted deploy shows the honest note and never offers a rollback to it", async () => {
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "FAILED", exitCode: -1, rollbackable: false, isCurrent: false, note: "interrupted", rollout: null, logs: "Deployment interrupted: the hub restarted…" }));
    vi.spyOn(api, "getDeploymentFailure").mockResolvedValue(failure({ code: "interrupted", certain: true }));
    wrap();
    expect(await screen.findByText(/hub restarted while this deploy was in progress/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Roll back to this version" })).toBeNull();
  });

  it("a RUNNING deploy that is cancellable offers Cancel (→ api.cancelDeployment) and shows the live-follow state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: false, body: null } as unknown as Response); // no live stream in tests
    vi.spyOn(api, "getDeployment").mockResolvedValue(dep({ status: "RUNNING", exitCode: null, durationMs: null, finishedAt: null, logs: null, hasLogs: false, rollbackable: false, isCurrent: false, cancellable: true, rollout: null }));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel deploy" }));
    await waitFor(() => expect(api.cancelDeployment).toHaveBeenCalledWith("app1", "d2"));
    // the SSE fetch was refused in this test → the pane never claims to be following
    await waitFor(() => expect(screen.getAllByText(/No live log is available for this run/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/Live — following the build/)).toBeNull();
    expect(screen.getByText("in progress")).toBeTruthy(); // the Finished step is active
  });

  it("404 / 403 from the hub render the not-found / forbidden states (ApiError status, never message sniffing); other errors show the generic error", async () => {
    vi.spyOn(api, "getDeployment").mockRejectedValue(new ApiError(404, "deployment not found"));
    wrap();
    expect(await screen.findByText(/does not exist or belongs to another app/)).toBeTruthy();
    expect(api.getDeployment).toHaveBeenCalledTimes(1); // a 404 is not retried
    cleanup();
    vi.spyOn(api, "getDeployment").mockRejectedValue(new ApiError(403, "Forbidden"));
    wrap();
    expect(await screen.findByText(/need write access/)).toBeTruthy();
    cleanup();
    const plain = vi.spyOn(api, "getDeployment").mockRejectedValue(new Error("deployment 404 not found at all")); // a message is never a status
    plain.mockClear();
    wrap();
    // a non-HTTP failure is retried (twice, with backoff) before the generic error with a retry button appears
    expect(await screen.findByRole("button", { name: "Try again" }, { timeout: 12_000 })).toBeTruthy();
    expect(plain).toHaveBeenCalledTimes(3);
  }, 20_000);
});
