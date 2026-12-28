import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import en from "../../../i18n/locales/en/appErrors.json";
import { hubNow } from "../../../lib/clock-skew";
import { api, ApiError } from "../../../lib/api";
import type { ErrorGroup, ErrorGroupDetail, ErrorSample, ErrorSource } from "../../../lib/app-errors";
import type { Team } from "../../../lib/types";
import ErrorsPage from "./page";
import ErrorPage from "./[id]/page";
import SourcesPage from "./sources/page";
import ConnectPage from "./sources/new/page";
import SourcePage from "./sources/[id]/page";

const nav = vi.hoisted(() => ({ push: vi.fn(), id: "g1", query: "", confirm: vi.fn(async () => true), toast: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: nav.id }), useRouter: () => ({ push: nav.push }), useSearchParams: () => new URLSearchParams(nav.query) }));
vi.mock("../../../components/team-scope", () => ({ useTeamScope: () => ({ teamId: "t1", setTeamId: vi.fn() }) }));
vi.mock("../../../components/toast", () => ({ useToast: () => nav.toast }));
vi.mock("../../../components/confirm", () => ({ useConfirm: () => nav.confirm }));

const team = (permissions: string[]) => [{ id: "t1", name: "Shop", role: "MEMBER", permissions }] as unknown as Team[];
const source = (over: Partial<ErrorSource> = {}): ErrorSource => ({
  id: "s1", kind: "crashlytics", name: "Shop for Android", teamId: "t1", appId: null, app: "1:1234567890:android:0a1b2c3d4e5f", enabled: true, allowedKeys: [], retentionDays: 30, state: "ok", failure: null,
  lastEventAt: "2026-12-28T06:00:00Z", syncedAt: "2026-12-28T07:00:00Z", nextAt: "2999-01-01T00:00:00Z", dropped: 0, open: 2, alertOn: ["new", "returned", "rising"], escalation: [], createdAt: "2026-12-01T00:00:00Z", ...over,
});
const group = (over: Partial<ErrorGroup> = {}): ErrorGroup => ({
  id: "g1", sourceId: "s1", sourceName: "Shop for Android", appId: null, kind: "crash", service: "", title: "IllegalStateException", detail: "cart is closed", culprit: "Cart.total", status: "open", count: 41,
  firstAt: "2026-12-20T09:00:00Z", lastAt: "2026-12-28T06:00:00Z", firstRelease: "1.4.0", lastRelease: null, returnedAt: null, acknowledgedAt: null, trend: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3], ...over,
});
const sample = (over: Partial<ErrorSample> = {}): ErrorSample => ({
  at: Date.parse("2026-12-28T06:00:00Z"), kind: "crash", release: "1.4.0", commit: null, context: { os: "Android 16" }, keys: { cart: "3" }, steps: [{ at: Date.parse("2026-12-28T05:59:00Z"), name: "open_cart" }], person: null, trace: null,
  thrown: [{ type: "IllegalStateException", message: "cart is closed", frames: [{ fn: "Cart.total", file: "Cart.kt", line: 41, app: true }, { fn: "Handler.dispatch", file: "Handler.java", line: 106, app: false }] }], ...over,
});
const detail = (over: Partial<ErrorGroupDetail> = {}): ErrorGroupDetail => ({ ...group(), resolvedAt: null, resolvedIn: null, link: null, alert: null, first: null, last: null, days: [], samples: [sample()], ...over });

const inHub = (ms: number) => new Date(hubNow() + ms).toISOString();
const show = (page: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>{page}</I18nProvider>
    </QueryClientProvider>,
  );
beforeEach(() => {
  nav.id = "g1";
  nav.query = "";
  vi.spyOn(api, "listTeams").mockResolvedValue(team(["apps:config", "integrations"]));
  vi.spyOn(api, "listChannels").mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  nav.push.mockClear();
  nav.toast.mockClear();
  nav.confirm.mockClear();
});

describe("the list of errors", () => {
  it("shows the open ones of the team in view, narrows them and goes on with the next page", async () => {
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source(), source({ id: "s2", name: "api", appId: "a1" }), source({ id: "s9", name: "Not mine", teamId: "t2" })]);
    const list = vi.spyOn(api, "listErrorGroups").mockImplementation(async (q) => (q.after ? { groups: [group(), group({ id: "g2", title: "TypeError", kind: "error" })], next: null } : { groups: [group()], next: "5.g1" }));
    show(<ErrorsPage />);
    expect((await screen.findByRole("link", { name: "IllegalStateException" })).getAttribute("href")).toBe("/errors/g1");
    expect(list).toHaveBeenLastCalledWith({ teamId: "t1", sourceId: undefined, status: "open", sort: "last", q: undefined, after: undefined });
    expect(screen.queryByRole("option", { name: "Not mine" })).toBeNull();
    expect(screen.getByRole("img", { name: "6 times in the last 14 days" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: en.more }));
    expect(await screen.findByRole("link", { name: "TypeError" })).toBeTruthy();
    // it moved to the next page meanwhile, and is still one row
    expect(screen.getAllByRole("link", { name: "IllegalStateException" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: en.show.all }));
    fireEvent.change(screen.getByLabelText(en.source), { target: { value: "s2" } });
    fireEvent.change(screen.getByLabelText(en.search), { target: { value: " cart " } });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith({ teamId: undefined, sourceId: "s2", status: undefined, sort: "last", q: "cart", after: undefined }));
  });

  it("opens for one source, and says which source does not work", async () => {
    nav.query = "source=s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ state: "failing", failure: "permission" })]);
    const list = vi.spyOn(api, "listErrorGroups").mockResolvedValue({ groups: [], next: null });
    show(<ErrorsPage />);
    const notice = await screen.findByText(new RegExp(en.failure.permission));
    expect(within(notice).getByRole("link").getAttribute("href")).toBe("/errors/sources/s1");
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s1" })));
  });

  it("shows the source a link names also when it belongs to a team that is not in view", async () => {
    nav.query = "source=s9";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ id: "s9", name: "Elsewhere", teamId: "t2" })]);
    const list = vi.spyOn(api, "listErrorGroups").mockResolvedValue({ groups: [group({ sourceId: "s9" })], next: null });
    show(<ErrorsPage />);
    expect(await screen.findByRole("link", { name: "IllegalStateException" })).toBeTruthy();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ teamId: undefined, sourceId: "s9" }));
  });

  it("names the source a link opened it for, and says so when that source is gone", async () => {
    nav.query = "source=s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source()]);
    vi.spyOn(api, "listErrorGroups").mockResolvedValue({ groups: [group()], next: null });
    show(<ErrorsPage />);
    expect(await screen.findByLabelText(en.source)).toBeTruthy();
    expect(screen.queryByText(en.sourceGone)).toBeNull();
    cleanup();
    nav.query = "source=gone";
    show(<ErrorsPage />);
    expect(await screen.findByText(en.sourceGone)).toBeTruthy();
  });

  it("does not offer connecting when no single team allows all of it", async () => {
    vi.spyOn(api, "listTeams").mockResolvedValue([{ ...team(["integrations"])[0]!, id: "t7" }, { ...team(["apps:config"])[0]!, id: "t8" }]);
    vi.spyOn(api, "listErrorSources").mockResolvedValue([]);
    show(<ErrorsPage />);
    expect(await screen.findByText(en.startServiceAsk)).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.connect })).toBeNull();
  });

  it("says what to do when nothing is connected, and offers connecting only to who may", async () => {
    vi.spyOn(api, "listErrorSources").mockResolvedValue([]);
    const list = vi.spyOn(api, "listErrorGroups");
    show(<ErrorsPage />);
    expect((await screen.findByRole("link", { name: en.connect })).getAttribute("href")).toBe("/errors/sources/new");
    expect(list).not.toHaveBeenCalled();
    cleanup();
    vi.spyOn(api, "listTeams").mockResolvedValue(team(["apps:config"]));
    show(<ErrorsPage />);
    expect(await screen.findByText(en.startServiceAsk)).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.connect })).toBeNull();
    cleanup();
    vi.spyOn(api, "listTeams").mockResolvedValue(team([]));
    show(<ErrorsPage />);
    expect(await screen.findByText(en.deniedTitle)).toBeTruthy();
  });
});

describe("one error", () => {
  it("shows where it was thrown, the app's own lines first, and what is not known as unknown", async () => {
    vi.spyOn(api, "getErrorGroup").mockResolvedValue(detail());
    show(<ErrorPage />);
    expect(await screen.findByText("Cart.kt:41")).toBeTruthy();
    expect(screen.queryByText(/Handler\.java/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 library line" }));
    expect(screen.getByText("Handler.java:106")).toBeTruthy();
    expect(screen.getByText("in 1.4.0")).toBeTruthy();
    expect(screen.getByText(en.releaseUnknown)).toBeTruthy();
    expect(screen.getByText("Android 16")).toBeTruthy();
    expect(screen.getByText("open_cart")).toBeTruthy();
    expect(screen.getByText(en.daysNone)).toBeTruthy();
  });

  it("links to the deployment that brought it, and goes through the examples", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    vi.spyOn(api, "getErrorGroup").mockResolvedValue(detail({ appId: "a1", first: { commit, deploymentId: "d1", at: null }, last: { commit, deploymentId: null, at: null }, samples: [sample(), sample({ at: 1, context: { os: "Android 9" } })] }));
    show(<ErrorPage />);
    expect((await screen.findByRole("link", { name: "Deployment of 0123456" })).getAttribute("href")).toBe("/apps/a1/deployments/d1");
    expect(screen.getByText("Commit 0123456")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.older }));
    expect(screen.getByText("Android 9")).toBeTruthy();
    expect(screen.getByText("2 of 2")).toBeTruthy();
  });

  it("is resolved with the release that has the fix, and can be opened again", async () => {
    vi.spyOn(api, "getErrorGroup").mockResolvedValue(detail());
    const set = vi.spyOn(api, "setErrorStatus").mockResolvedValueOnce(detail({ status: "resolved", resolvedIn: "1.5.0" })).mockResolvedValue(detail());
    show(<ErrorPage />);
    fireEvent.change(await screen.findByLabelText(en.release), { target: { value: " 1.5.0 " } });
    fireEvent.click(screen.getByRole("button", { name: en.resolve }));
    expect(await screen.findByText(/Resolved in 1\.5\.0\./)).toBeTruthy();
    expect(set).toHaveBeenCalledWith("g1", "resolved", "1.5.0");
    fireEvent.click(screen.getByRole("button", { name: en.reopen }));
    await waitFor(() => expect(set).toHaveBeenLastCalledWith("g1", "open", undefined));
  });

  it("can be taken by one person, so that nobody else is told, and given back", async () => {
    const alert = { reason: "returned" as const, startedAt: "2026-12-28T06:00:00Z", announcedAt: "2026-12-28T06:01:00Z", told: 2, waitsUntil: null, acknowledgedBy: null, escalated: 1 };
    vi.spyOn(api, "getErrorGroup").mockResolvedValue(detail({ alert }));
    const act = vi.spyOn(api, "acknowledgeError").mockResolvedValueOnce(detail({ alert: { ...alert, acknowledgedBy: "ann@example.com" }, acknowledgedAt: "2026-12-28T06:10:00Z" })).mockResolvedValue(detail({ alert }));
    show(<ErrorPage />);
    expect(await screen.findByText(/^Announced as back on/)).toBeTruthy();
    expect(screen.getByText(/1 further channel was told\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.alerts.take }));
    expect(await screen.findByText(/^ann@example\.com has been on it since/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.alerts.giveBack }));
    expect(await screen.findByRole("button", { name: en.alerts.take })).toBeTruthy();
    expect(act.mock.calls).toEqual([["g1", true], ["g1", false]]);
  });

  it("says that its alert waits for the end of maintenance, and offers nothing to take when nobody was told", async () => {
    const waiting = { reason: "new" as const, startedAt: "2026-12-28T06:00:00Z", announcedAt: null, told: 0, waitsUntil: "2026-12-28T08:00:00Z", acknowledgedBy: null, escalated: 0 };
    const get = vi.spyOn(api, "getErrorGroup").mockResolvedValue(detail({ alert: waiting }));
    show(<ErrorPage />);
    expect(await screen.findByText(/^Maintenance is planned\./)).toBeTruthy();
    cleanup();
    get.mockResolvedValue(detail({ alert: { ...waiting, announcedAt: "2026-12-28T06:01:00Z", waitsUntil: null } }));
    show(<ErrorPage />);
    expect(await screen.findByText(new RegExp(en.alerts.toldNobody))).toBeTruthy();
    expect(screen.queryByText(/^Announced/)).toBeNull();
    cleanup();
    get.mockResolvedValue(detail());
    show(<ErrorPage />);
    expect(await screen.findByRole("button", { name: en.resolve })).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.alerts.take })).toBeNull();
  });

  it("says so when it is gone", async () => {
    vi.spyOn(api, "getErrorGroup").mockRejectedValue(new ApiError(404, "not found"));
    show(<ErrorPage />);
    expect(await screen.findByText(en.gone)).toBeTruthy();
  });
});

describe("sources", () => {
  it("are listed with what is wrong with them", async () => {
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ state: "failing", failure: "auth" }), source({ id: "s2", name: "api", appId: "a1", state: "waiting", open: 0, lastEventAt: null })]);
    show(<SourcesPage />);
    expect((await screen.findByRole("link", { name: "Shop for Android" })).getAttribute("href")).toBe("/errors/sources/s1");
    expect(screen.getByText(en.failure.auth)).toBeTruthy();
    expect(screen.getByText(en.ownApp)).toBeTruthy();
    expect(screen.getByRole("link", { name: "2" }).getAttribute("href")).toBe("/errors?source=s1");
  });

  it("are connected with a key that is a key, for the team in view", async () => {
    const key = JSON.stringify({ client_email: "reader@example.com", private_key: "k" });
    const connect = vi.spyOn(api, "connectErrorSource").mockResolvedValue(source({ id: "new" }));
    show(<ConnectPage />);
    const button = await screen.findByRole("button", { name: en.connectNow });
    fireEvent.change(screen.getByLabelText(en.name), { target: { value: "Shop" } });
    fireEvent.change(screen.getByLabelText(en.appId), { target: { value: "com.shop.app" } });
    expect(screen.getByText(en.appIdWrong)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(en.appId), { target: { value: "1:1234567890:android:0a1b2c3d4e5f" } });
    fireEvent.change(screen.getByLabelText(en.key), { target: { value: "{}" } });
    expect(screen.getByText(en.keyWrong)).toBeTruthy();
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByTestId("key-file"), { target: { files: [new File([key], "key.json", { type: "application/json" })] } });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/errors/sources/new"));
    expect(connect).toHaveBeenCalledWith({ teamId: "t1", kind: "crashlytics", name: "Shop", app: "1:1234567890:android:0a1b2c3d4e5f", key });
  });

  it("show the first read as it goes, then what to do about what failed", async () => {
    nav.id = "s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ state: "waiting", syncedAt: null, nextAt: inHub(-60_000) })]);
    show(<SourcePage />);
    expect(await screen.findByText(en.reading)).toBeTruthy();
    expect(screen.getByRole("button", { name: en.readingShort })).toBeDisabled();
    cleanup();
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ state: "failing", failure: "disabled" })]);
    const check = vi.spyOn(api, "checkErrorSource").mockResolvedValue(source({ state: "failing", failure: "disabled", nextAt: inHub(0) }));
    show(<SourcePage />);
    expect(await screen.findByText(en.fix.disabled)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.check }));
    await waitFor(() => expect(nav.toast).toHaveBeenCalledWith(en.checking, "success"));
    expect(check).toHaveBeenCalledWith("s1");
  });

  it.each<[string, Partial<ErrorSource>, string]>([
    ["nobody read it for hours", { state: "stale", nextAt: inHub(-7_200_000) }, en.staleNote],
    ["it was just turned on again", { state: "stale", nextAt: inHub(-1_000) }, en.reading],
    ["the hub could not keep what it read", { state: "waiting", syncedAt: null, nextAt: inHub(900_000) }, en.waitingNote],
  ])("say what is going on when %s", async (_name, over, text) => {
    nav.id = "s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source(over)]);
    show(<SourcePage />);
    expect(await screen.findByText(text)).toBeTruthy();
    if (text !== en.reading) expect(screen.getByRole("button", { name: en.check })).toBeEnabled();
  });

  it("say that a service asked to wait only when it did", async () => {
    nav.id = "s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ state: "failing", failure: "quota" })]);
    vi.spyOn(api, "checkErrorSource").mockResolvedValue(source({ state: "failing", failure: "quota", nextAt: inHub(3_600_000) }));
    show(<SourcePage />);
    fireEvent.click(await screen.findByRole("button", { name: en.check }));
    await waitFor(() => expect(nav.toast).toHaveBeenCalledWith(en.askedToWait, "success"));
  });

  it("offer nothing that their own team does not allow", async () => {
    nav.id = "s1";
    vi.spyOn(api, "listTeams").mockResolvedValue([...team(["apps:config"]), { id: "t2", name: "Other", role: "ADMIN", permissions: ["apps:config", "integrations"] } as unknown as Team]);
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source({ state: "failing", failure: "auth" })]);
    show(<SourcePage />);
    expect(await screen.findByText(en.fix.auth)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    expect(screen.getByRole("link", { name: en.showErrors })).toBeTruthy();
  });

  it("say who gets the alerts, and save which ones and who is told when nobody takes an error", async () => {
    nav.id = "s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source()]);
    const channel = (id: string, over: object) => ({ id, name: id, type: "slack", teamId: "t1", enabled: true, eventTypes: [], categories: [], minSeverity: "info", topics: null, canWrite: true, ...over });
    const channels = vi.spyOn(api, "listChannels").mockResolvedValue([channel("lead", {}), channel("theirs", { teamId: "t2", categories: ["errors"] })]);
    const update = vi.spyOn(api, "updateErrorSource").mockResolvedValue(source({ alertOn: ["new", "returned"], escalation: [{ channelId: "lead", afterMin: 15 }] }));
    show(<SourcePage />);
    expect(await screen.findByText(new RegExp(en.alerts.toNobody))).toBeTruthy();
    const save = screen.getByRole("button", { name: en.alerts.save });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByLabelText(en.alerts.on.rising));
    fireEvent.click(screen.getByRole("button", { name: "Add a step" }));
    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith("s1", { alertOn: ["new", "returned"], escalation: [{ channelId: "lead", afterMin: 15 }] }));
    await waitFor(() => expect(screen.getByRole("button", { name: en.alerts.save })).toBeDisabled());
    cleanup();
    channels.mockResolvedValue([channel("ops", { categories: ["errors"] }), channel("new-only", { eventTypes: ["error_new"] }), channel("night", { categories: ["errors"], minSeverity: "critical" }), channel("off", { categories: ["errors"], enabled: false })]);
    show(<SourcePage />);
    expect(await screen.findByText(/These channels get the alerts: ops, new-only, night \(only crashes and freezes\)\./)).toBeTruthy();
  });

  it("save only what was changed, forget a person and are deleted, each after a question", async () => {
    nav.id = "s1";
    vi.spyOn(api, "listErrorSources").mockResolvedValue([source()]);
    const update = vi.spyOn(api, "updateErrorSource").mockResolvedValue(source({ allowedKeys: ["cart"], retentionDays: 7 }));
    const forget = vi.spyOn(api, "forgetErrorPerson").mockResolvedValue({ removed: 2 });
    const remove = vi.spyOn(api, "deleteErrorSource").mockResolvedValue(undefined);
    show(<SourcePage />);
    const save = await screen.findByRole("button", { name: en.save });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText(en.allowed), { target: { value: "cart size!" } });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText(en.allowed), { target: { value: "cart\n" } });
    fireEvent.change(screen.getByLabelText(en.retention), { target: { value: "7" } });
    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith("s1", { retentionDays: 7, allowedKeys: ["cart"] }));

    fireEvent.change(screen.getByLabelText(en.person), { target: { value: " user-7 " } });
    nav.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: en.forget }));
    await waitFor(() => expect(nav.confirm).toHaveBeenCalledTimes(1));
    expect(forget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: en.forget }));
    await waitFor(() => expect(forget).toHaveBeenCalledWith("s1", "user-7"));

    nav.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: en.remove }));
    await waitFor(() => expect(nav.confirm).toHaveBeenCalledTimes(3));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: en.remove }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/errors/sources"));
    expect(remove).toHaveBeenCalledWith("s1");
  });
});
