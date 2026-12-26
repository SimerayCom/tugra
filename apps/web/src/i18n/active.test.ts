import { describe, it, expect, afterEach } from "vitest";
import { activeLanguage, activeT, hubErrorText, setActiveLocale } from "./active";
import { parseApiErrorBody } from "../lib/api";
import en from "./locales/en";

afterEach(() => setActiveLocale("en", en));

describe("texts outside React", () => {
  it("follow the language on the screen, with English where it has none", () => {
    setActiveLocale("xx", { errors: { retry: "Tekrar dene" } });
    expect(activeLanguage()).toBe("xx");
    expect(activeT("errors.retry")).toBe("Tekrar dene");
    expect(activeT("errors.reload")).toBe("Reload");
  });
});

describe("what the hub says about a failed request", () => {
  const own = "the server alpha is offline";

  it("stays as the hub wrote it in English", () => {
    expect(hubErrorText("agent_offline", own)).toBe(own);
  });
  it("is told in the language of the panel when its code has a text there", () => {
    setActiveLocale("xx", { errors: { code: { agent_offline: "Sunucunun ajanı çevrimdışı." } } });
    expect(hubErrorText("agent_offline", own)).toBe("Sunucunun ajanı çevrimdışı.");
    expect(parseApiErrorBody({ code: "agent_offline", message: own }, "Conflict")).toMatchObject({ message: "Sunucunun ajanı çevrimdışı.", code: "agent_offline" });
  });
  it("stays the hub's own sentence without a code or without a text for it, never a general English one", () => {
    setActiveLocale("xx", {});
    expect(hubErrorText("agent_offline", own)).toBe(own);
    expect(hubErrorText(undefined, own)).toBe(own);
    expect(hubErrorText("run.failed", own)).toBe(own);
  });
});
