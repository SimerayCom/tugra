import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { observeServerDate, resetClockSkew } from "../lib/clock-skew";
import { StaleNote } from "./stale-note";

afterEach(() => { cleanup(); resetClockSkew(); });

const show = (query: { data: unknown; isError: boolean; dataUpdatedAt: number }) => render(<I18nProvider><StaleNote query={query} /></I18nProvider>);

it("says how old the content is also when this computer's clock is wrong", () => {
  const now = Date.now();
  observeServerDate(new Date(now - 600_000).toUTCString(), now, now); // the hub's clock is ten minutes behind this one
  show({ data: {}, isError: true, dataUpdatedAt: now - 3_600_000 });
  expect(screen.getByRole("status")).toHaveTextContent("1h ago");
});

it("says nothing over fresh content, and nothing when there is no content to be stale", () => {
  show({ data: {}, isError: false, dataUpdatedAt: Date.now() });
  show({ data: undefined, isError: true, dataUpdatedAt: 0 });
  expect(screen.queryByRole("status")).toBeNull();
});
