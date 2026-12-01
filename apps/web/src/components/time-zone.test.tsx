import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import type { PublicUser } from "../lib/types";
import { formatClock } from "../lib/format-time";
import { setCurrentTimeZone } from "../lib/time-zone";

const h = vi.hoisted(() => ({ user: null as Partial<PublicUser> | null }));
vi.mock("../lib/auth", () => ({ useAuth: () => ({ user: h.user }) }));

import { TimeZoneProvider, useTimeZone } from "./time-zone";

const T = Date.UTC(2026, 10, 15, 14, 5, 9);

// A child that formats through the plain function (no hook), like most of the panel does.
function Child() {
  return (
    <div>
      <span data-testid="clock">{formatClock(T, "local")}</span>
      <span data-testid="zone">{useTimeZone()}</span>
    </div>
  );
}

const wrap = () =>
  render(
    <TimeZoneProvider>
      <Child />
    </TimeZoneProvider>,
  );

afterEach(() => {
  cleanup();
  setCurrentTimeZone(null);
  h.user = null;
});

describe("TimeZoneProvider", () => {
  it("uses the user's own zone first", () => {
    h.user = { timezone: "Asia/Tokyo", effectiveTimezone: "Asia/Tokyo", hubTimezone: "Europe/Istanbul" };
    wrap();
    expect(screen.getByTestId("zone").textContent).toBe("Asia/Tokyo");
    expect(screen.getByTestId("clock").textContent).toMatch(/11:05:09 PM|23:05:09/);
  });

  it("uses the hub default when the user chose none", () => {
    h.user = { timezone: null, effectiveTimezone: "Europe/Istanbul", hubTimezone: "Europe/Istanbul" };
    wrap();
    expect(screen.getByTestId("zone").textContent).toBe("Europe/Istanbul");
    expect(screen.getByTestId("clock").textContent).toMatch(/5:05:09 PM|17:05:09/);
  });

  it("uses the browser's zone when signed out", () => {
    h.user = null;
    wrap();
    expect(screen.getByTestId("zone").textContent).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(screen.getByTestId("clock").textContent).toBe(new Date(T).toLocaleTimeString());
  });

  it("repaints plain-function formatters when the zone changes", () => {
    h.user = { timezone: null, effectiveTimezone: "Europe/Istanbul" };
    const { rerender } = wrap();
    expect(screen.getByTestId("clock").textContent).toMatch(/5:05:09 PM|17:05:09/);
    h.user = { timezone: "Asia/Tokyo", effectiveTimezone: "Asia/Tokyo" };
    rerender(
      <TimeZoneProvider>
        <Child />
      </TimeZoneProvider>,
    );
    expect(screen.getByTestId("clock").textContent).toMatch(/11:05:09 PM|23:05:09/);
  });
});
