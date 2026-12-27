import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import texts from "../i18n/locales/en/sshKex.json";
import { api } from "../lib/api";
import type { SshKexView } from "../lib/types";
import { ServerSshKexCard } from "./server-ssh-kex-card";
import { ToastProvider } from "./toast";

const PQ = "sntrup761x25519-sha512@openssh.com";
const view = (over: Partial<SshKexView> = {}): SshKexView => ({
  state: "off",
  version: "OpenSSH 9.6p1",
  keeps: [PQ],
  drops: ["curve25519-sha256"],
  trialEndsAt: null,
  blocker: null,
  logins: [{ user: "root", address: "198.51.100.4", count: 3 }],
  sftpDestinations: { names: [], others: 0, unknown: 0 },
  ...over,
});
const trialView = (over: Partial<SshKexView> = {}) => view({ state: "trial", drops: [], trialEndsAt: new Date(Date.now() + 900_000).toISOString(), ...over });

const show = (props: { canWrite?: boolean; online?: boolean } = {}) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
      <I18nProvider>
        <ToastProvider>
          <ServerSshKexCard id="s1" canWrite={props.canWrite ?? true} online={props.online} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
const button = (name: string) => screen.queryByRole("button", { name });
const check = async (v: SshKexView) => {
  vi.spyOn(api, "getServerSshKex").mockResolvedValue(v);
  show();
  fireEvent.click(button(texts.check)!);
  await waitFor(() => expect(button(texts.check)).toBeNull());
};

afterEach(cleanup);
beforeEach(() => void vi.restoreAllMocks());

describe("post-quantum SSH only card", () => {
  it("reads nothing from the server until asked", () => {
    const read = vi.spyOn(api, "getServerSshKex").mockResolvedValue(view());
    show();
    expect(button(texts.check)).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });

  it("is not there for somebody who may not operate the server, and waits for the agent", () => {
    show({ canWrite: false });
    expect(screen.queryByText(texts.title)).toBeNull();
    cleanup();
    show({ online: false });
    expect((button(texts.check) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(texts.offline)).toBeTruthy();
  });

  it("says what goes away, what cannot connect any more and who logged in, before the trial", async () => {
    await check(view());
    expect(screen.getByText("curve25519-sha256")).toBeTruthy();
    expect(screen.getByText(texts.clientsOld)).toBeTruthy();
    expect(screen.getByText("root@198.51.100.4")).toBeTruthy();
    expect(button(texts.trial)).toBeTruthy();
    expect(button(texts.keep)).toBeNull();
  });

  it("a log that cannot be read is not shown as nobody", async () => {
    await check(view({ logins: null }));
    expect(screen.getByText(texts.loginsUnknown)).toBeTruthy();
  });

  it("start, then keep", async () => {
    const start = vi.spyOn(api, "startServerSshKexTrial").mockResolvedValue(trialView());
    const keep = vi.spyOn(api, "keepServerSshKex").mockResolvedValue(view({ state: "on", drops: [] }));
    await check(view());
    fireEvent.click(button(texts.trial)!);
    await waitFor(() => expect(button(texts.keep)).toBeTruthy());
    expect(start).toHaveBeenCalledWith("s1");
    expect(button(texts.undo)).toBeTruthy();
    fireEvent.click(button(texts.keep)!);
    await waitFor(() => expect(button(texts.keep)).toBeNull());
    expect(keep).toHaveBeenCalledWith("s1");
    expect(button(texts.undo)).toBeTruthy();
  });

  it("a trial whose timer is gone says so", async () => {
    await check(trialView({ trialEndsAt: null }));
    expect(screen.getByText(texts.trialNoTimer)).toBeTruthy();
  });

  it("Tugra's own SFTP backups on this server: no trial, and which destinations", async () => {
    await check(view({ blocker: "tugra_sftp", sftpDestinations: { names: ["nightly"], others: 2, unknown: 0 } }));
    expect(button(texts.trial)).toBeNull();
    expect(screen.getByText("nightly")).toBeTruthy();
    expect(screen.getByText("2 more, of other teams")).toBeTruthy();
  });

  it("destinations outside this team are said before the trial, and do not stop it", async () => {
    await check(view({ sftpDestinations: { names: [], others: 2, unknown: 0 } }));
    expect(screen.getByText(texts.sftpOutside.replace("{count}", "2"))).toBeTruthy();
    expect(button(texts.trial)).toBeTruthy();
  });

  it("destinations that could not be looked up are said, and do not stop the trial", async () => {
    await check(view({ sftpDestinations: { names: [], others: 0, unknown: 2 } }));
    expect(screen.getByText(texts.sftpUnknown.replace("{count}", "2"))).toBeTruthy();
    expect(button(texts.trial)).toBeTruthy();
  });

  it("a trial that started although its answer was lost is shown after the error", async () => {
    vi.spyOn(api, "startServerSshKexTrial").mockRejectedValue(new Error("lost"));
    await check(view());
    vi.spyOn(api, "getServerSshKex").mockResolvedValue(trialView());
    fireEvent.click(button(texts.trial)!);
    await waitFor(() => expect(button(texts.keep)).toBeTruthy());
  });

  it("a trial the server took back shows the reason and leaves the button", async () => {
    vi.spyOn(api, "startServerSshKexTrial").mockRejectedValue(new Error("a test connection did not get through"));
    await check(view());
    fireEvent.click(button(texts.trial)!);
    expect((await screen.findByRole("alert")).textContent).toContain("test connection");
    expect(button(texts.trial)).toBeTruthy();
  });

  it("every text the card names exists, and none is left over", () => {
    const src = readFileSync(path.resolve(__dirname, "server-ssh-kex-card.tsx"), "utf8");
    const flat = (o: object, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [p + k] : flat(v, `${p}${k}.`)));
    const literal = new Set([...src.matchAll(/["'`]sshKex\.([A-Za-z0-9_.]+)["'`]/g)].map((m) => m[1]));
    const keys = flat(texts);
    expect([...literal].filter((k) => !keys.includes(k))).toEqual([]);
    expect(keys.filter((k) => !literal.has(k) && !/^(state|blocker)\./.test(k))).toEqual([]);
    expect(Object.keys(texts.state).sort()).toEqual(["native", "off", "on", "trial"]);
    expect(Object.keys(texts.blocker).sort()).toEqual(["no_include", "no_sshd", "no_systemd", "tugra_sftp", "unsupported"]);
  });
});
