import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";

// A screen that settles after chained requests can take longer than Testing Library's 1 s default on a loaded CI runner
// (a full web suite takes ~11 minutes there). The setup file raises the wait, so a slow render is waited for instead of
// failing a test that is otherwise right; a query that never finds its element still fails.
function SlowScreen() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setReady(true), 1500);
    return () => clearTimeout(t);
  }, []);
  return <div>{ready ? "settled" : "loading"}</div>;
}

describe("async waits on a slow runner", () => {
  it("waits longer than one second for a render that is only slow", async () => {
    render(<SlowScreen />);
    expect(await screen.findByText("settled")).toBeTruthy();
  });

  it("still fails for an element that never appears", async () => {
    render(<SlowScreen />);
    await expect(screen.findByText("never", {}, { timeout: 300 })).rejects.toThrow();
  });
});
