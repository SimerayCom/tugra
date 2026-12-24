import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nProvider } from "../i18n/provider";
import { HostIcons, hostKey, osOf } from "./host-icons";

afterEach(cleanup);
const show = (server: Parameters<typeof HostIcons>[0]["server"]) => render(<I18nProvider><HostIcons server={server} /></I18nProvider>);
const names = () => screen.queryAllByRole("img").map((i) => i.getAttribute("aria-label"));

describe("HostIcons", () => {
  it("names the operating system and the provider", () => {
    show({ os: "ubuntu", osVersion: "24.04", runsOn: "hetzner" });
    expect(names()).toEqual(["Ubuntu 24.04", "Runs on Hetzner"]);
  });

  it("a system or a provider without a logo still says its name", () => {
    show({ os: "Void", osVersion: null, runsOn: "aws" });
    expect(names()).toEqual(["Void", "Runs on AWS"]);
    cleanup();
    show({ os: null, osVersion: null, runsOn: "some-cloud" });
    expect(names()).toEqual(["Runs on some-cloud"]);
  });

  it("shows nothing before the agent has reported (and with an older hub)", () => {
    const { container } = show({ os: null, osVersion: null });
    expect(container.textContent).toBe("");
    expect(names()).toEqual([]);
  });

  it("knows the openSUSE family, and a changed host is a changed row", () => {
    expect(osOf("opensuse-leap")?.name).toBe("openSUSE");
    expect(osOf("constructor")?.name).toBe("constructor");
    expect(hostKey({ os: "debian", osVersion: "13", runsOn: null })).not.toBe(hostKey({ os: "debian", osVersion: "13", runsOn: "ovh" }));
  });
});
