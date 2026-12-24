import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { ServerFacts, archFamily } from "./server-facts";
import { api } from "../lib/api";
import type { ServerView } from "../lib/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = (over: Partial<ServerView> = {}) => {
  const server = { os: "ubuntu", osVersion: "24.04", arch: "arm64", kernel: "6.8.0", agentVersion: "0.1.0", cpuCores: 4, memTotalBytes: null, uptimeSeconds: null, ...over } as unknown as ServerView;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <ServerFacts server={server} />
      </I18nProvider>
    </QueryClientProvider>,
  );
};
const version = (latest: string) => vi.spyOn(api, "getInstanceVersion").mockResolvedValue({ current: latest, latest } as never);

describe("ServerFacts", () => {
  it("draws an icon on every row, names the distribution and the processor family", () => {
    version("0.1.0");
    show();
    for (const id of ["os", "arch", "kernel", "agent", "cpu", "ram", "uptime"]) expect(screen.getByTestId(`fact-${id}`).querySelector("svg")).not.toBeNull();
    expect(screen.getByText("Ubuntu 24.04")).toBeTruthy();
    expect(within(screen.getByTestId("fact-arch")).getByText("ARM")).toBeTruthy();
  });

  it("says whether the agent is up to date or outdated", async () => {
    version("0.1.0");
    show();
    expect(await screen.findByText("Up to date")).toBeTruthy();
    cleanup();
    version("0.2.0");
    show();
    expect(await screen.findByText("Outdated")).toBeTruthy();
    expect(screen.queryByText("Up to date")).toBeNull();
  });

  it("reads both spellings of an architecture, and nothing into an unknown one", () => {
    expect([archFamily("amd64"), archFamily("x86_64"), archFamily("aarch64"), archFamily("armv7l"), archFamily("riscv64"), archFamily(null)]).toEqual(["x86", "x86", "ARM", "ARM", null, null]);
  });
});
