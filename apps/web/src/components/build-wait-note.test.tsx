import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { BuildWaitNote } from "./build-wait-note";

afterEach(cleanup);
const GIB = 1024 ** 3;
const wrap = (ui: React.ReactElement) => render(<I18nProvider>{ui}</I18nProvider>);

describe("BuildWaitNote", () => {
  it("says the build waits for memory, with what it needs and what is free", () => {
    wrap(<BuildWaitNote wait={{ code: "ram", needBytes: 3 * GIB, freeBytes: 2.4 * GIB, running: 1, limit: null }} />);
    expect(screen.getByRole("status").textContent).toBe("Not enough free memory, waiting in the queue (needs ~3.0 GB, 2.4 GB free)");
  });

  it("names the server's limit, and the unreadable-memory case", () => {
    wrap(<BuildWaitNote wait={{ code: "cap", needBytes: GIB, freeBytes: 9 * GIB, running: 1, limit: 1 }} />);
    expect(screen.getByRole("status").textContent).toBe("Waiting in the queue: this server runs at most 1 build at once");
    cleanup();
    wrap(<BuildWaitNote wait={{ code: "unknown", needBytes: GIB, freeBytes: null, running: 1, limit: null }} />);
    expect(screen.getByRole("status").textContent).toContain("free memory could not be read");
    cleanup();
    wrap(<BuildWaitNote wait={{ code: "cleanup", needBytes: 0, freeBytes: null, running: 0, limit: null }} />);
    expect(screen.getByRole("status").textContent).toBe("Waiting in the queue: this server is being cleaned up, the build starts right after");
  });

  it("renders nothing when the deploy does not wait", () => {
    const { container } = wrap(<BuildWaitNote wait={null} />);
    expect(container.textContent).toBe("");
  });
});
