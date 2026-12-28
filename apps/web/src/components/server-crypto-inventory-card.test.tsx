import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import texts from "../i18n/locales/en/servers.json";
import { api } from "../lib/api";
import type { CryptoInventory } from "../lib/types";
import { ServerCryptoInventoryCard } from "./server-crypto-inventory-card";

const VIEW: CryptoInventory = {
  sshd: true,
  proxyCertificates: "none",
  lines: [
    { item: "ssh_kex", names: ["mlkem768x25519-sha256"], bits: null, count: null, status: "pq_hybrid" },
    { item: "ssh_host_key", names: ["RSA"], bits: 3072, count: null, status: "classical" },
    { item: "ssh_macs", names: [], bits: null, count: null, status: "unknown" },
  ],
};

const show = (props: { canWrite?: boolean; online?: boolean } = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <ServerCryptoInventoryCard id="s1" canWrite={props.canWrite ?? true} online={props.online} />
      </I18nProvider>
    </QueryClientProvider>,
  );

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ServerCryptoInventoryCard", () => {
  it("reads nothing until asked, then says for each line what it is", async () => {
    const spy = vi.spyOn(api, "getServerCryptoInventory").mockResolvedValue(VIEW);
    show();
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: texts.crypto.show }));
    expect(await screen.findByText("mlkem768x25519-sha256")).toBeTruthy();
    for (const s of Object.values(texts.crypto.status)) expect(screen.getByText(s)).toBeTruthy();
    expect(screen.getByText(texts.crypto.noCertificates)).toBeTruthy();
    expect(spy).toHaveBeenCalledWith("s1");
  });

  it("cannot be asked while the agent is offline, and is not there for someone who may not operate the server", () => {
    show({ online: false });
    expect((screen.getByRole("button", { name: texts.crypto.show }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    show({ canWrite: false });
    expect(screen.queryByRole("button", { name: texts.crypto.show })).toBeNull();
  });
});
