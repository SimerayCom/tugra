import { describe, it, expect } from "vitest";
import { NEW_APP_HOST_PORT_LOCAL, newAppHostPortBind } from "./host-port-default";

describe("the new-resource form's host port (T004)", () => {
  it("starts as this server only", () => {
    expect(NEW_APP_HOST_PORT_LOCAL).toBe(true);
    expect(newAppHostPortBind("8080", NEW_APP_HOST_PORT_LOCAL)).toBe("loopback");
  });
  it("sends nothing (the API's own default, every address) when the owner unticks it or sets no port", () => {
    expect(newAppHostPortBind("8080", false)).toBeUndefined();
    expect(newAppHostPortBind("", true)).toBeUndefined();
    expect(newAppHostPortBind("  ", true)).toBeUndefined();
  });
});
