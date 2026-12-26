import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { NodeDrainEffect, NodeDrainPreview } from "../lib/types";
import { NodeDrainPanel } from "./node-drain-panel";
import { ToastProvider } from "./toast";

const service = (id: string, effect: NodeDrainEffect, over: Partial<NodeDrainPreview["services"][number]> = {}) => ({ id, name: `svc-${id}`, app: null, ingress: false, tasks: 1, effect, ...over });
const preview = (over: Partial<NodeDrainPreview> = {}): NodeDrainPreview => ({
  serverId: "s2", name: "node-b", role: "worker", availability: "active", services: [service("web", "moves")], dataApps: [], blocked: false,
  needsAcknowledgement: { drain: false, remove: false }, confirm: "word-1", ...over,
});

let look: ReturnType<typeof vi.spyOn>;
const onClose = vi.fn();
const onDone = vi.fn();
const open = (action: "drain" | "remove", first: NodeDrainPreview | Error) => {
  look = vi.spyOn(api, "previewNodeDrain");
  if (first instanceof Error) look.mockRejectedValue(first as never);
  else look.mockResolvedValue(first as never);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <I18nProvider>
        <ToastProvider>
          <NodeDrainPanel clusterId="c1" serverId="s2" name="node-b" action={action} onClose={onClose} onDone={onDone} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

beforeEach(() => { onClose.mockReset(); onDone.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("NodeDrainPanel", () => {
  it("lists what moves, and drains with the word of that list", async () => {
    const drain = vi.spyOn(api, "drainNode").mockResolvedValue({ serverId: "s2", availability: "drain", clean: true });
    open("drain", preview({ services: [service("web", "moves"), service("in", "stops", { ingress: true, name: "tugra-swarm-proxy" })] }));
    expect(await screen.findByText("svc-web")).toBeTruthy();
    expect(screen.getByText("Moves to another node")).toBeTruthy();
    expect(screen.getByText("Cluster ingress (HTTPS)")).toBeTruthy(); // not its internal name
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(button("Drain node"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(drain).toHaveBeenCalledWith("c1", "s2", { confirm: "word-1", acknowledgeImpact: false });
  });

  it("asks for a yes when something stops", async () => {
    const drain = vi.spyOn(api, "drainNode").mockResolvedValue({ serverId: "s2", availability: "drain", clean: false });
    open("drain", preview({ services: [service("db", "waits", { app: { id: "a1", name: "shop" } })], needsAcknowledgement: { drain: true, remove: true } }));
    expect((await screen.findByRole("link", { name: "shop" })).getAttribute("href")).toBe("/apps/a1");
    expect(button("Drain node").disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button("Drain node"));
    await waitFor(() => expect(drain).toHaveBeenCalledWith("c1", "s2", { confirm: "word-1", acknowledgeImpact: true }));
    expect(await screen.findByText(/some have not stopped yet/)).toBeTruthy();
  });

  it("a list that changed is shown again, and the yes given to the old one does not count", async () => {
    const next = preview({ confirm: "word-2", services: [service("db", "waits"), service("new", "stops")], needsAcknowledgement: { drain: true, remove: true } });
    const drain = vi.spyOn(api, "drainNode").mockRejectedValue(new ApiError(409, "changed", "preview_changed", { preview: next }));
    open("drain", preview({ services: [service("db", "waits")], needsAcknowledgement: { drain: true, remove: true } }));
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(button("Drain node"));
    expect(await screen.findByText("svc-new")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/changed/);
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(button("Drain node").disabled).toBe(true);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("offers no way on when an app would start without its data, only another look", async () => {
    open("drain", preview({ services: [service("db", "starts_empty", { app: { id: "a1", name: "shop" } })], blocked: true, needsAcknowledgement: { drain: true, remove: true } }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Deploy it again first/);
    expect(screen.queryByRole("button", { name: "Drain node" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    look.mockResolvedValue(preview() as never);
    fireEvent.click(button("Check again"));
    expect(await screen.findByText("svc-web")).toBeTruthy();
    expect(button("Drain node").disabled).toBe(false);
  });

  it("removing also names the apps whose data stays on the server", async () => {
    const leave = vi.spyOn(api, "leaveSwarmNode").mockResolvedValue({} as never);
    open("remove", preview({ services: [], dataApps: [{ id: "a1", name: "shop" }], needsAcknowledgement: { drain: false, remove: true } }));
    expect(await screen.findByRole("link", { name: "shop" })).toBeTruthy();
    expect(button("Remove from cluster").disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button("Remove from cluster"));
    await waitFor(() => expect(leave).toHaveBeenCalledWith("c1", "s2", { confirm: "word-1", acknowledgeImpact: true }));
    expect(onDone).toHaveBeenCalled();
  });

  it("without an answer from the swarm nothing can be drained", async () => {
    open("drain", new ApiError(503, "the swarm did not list what runs on this node"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/did not list/);
    expect(screen.queryByRole("button", { name: "Drain node" })).toBeNull();
    expect(button("Check again").disabled).toBe(false);
    fireEvent.click(button("Cancel"));
    expect(onClose).toHaveBeenCalled();
  });
});
