import { describe, it, expect } from "vitest";
import { signedInRedirect } from "./auth-redirect";

describe("signedInRedirect: where a signed-in visitor of a sign-in page goes", () => {
  it("login, register and forgot-password go to the dashboard", () => {
    for (const p of ["/login", "/register", "/forgot-password"]) expect(signedInRedirect(p, "")).toBe("/dashboard");
  });
  it("a reset-password page without a token goes too (it shows nothing useful); with a token it stays", () => {
    expect(signedInRedirect("/reset-password", "")).toBe("/dashboard");
    expect(signedInRedirect("/reset-password", "?token=abc")).toBeNull();
  });
  it("the pages that work with a session are left alone", () => {
    for (const p of ["/invite/abc", "/oauth/authorize", "/two-factor-setup", "/verify-email", "/welcome", "/dashboard", "/"]) expect(signedInRedirect(p, "?next=/apps")).toBeNull();
  });
  it("follows a same-origin ?next=", () => {
    expect(signedInRedirect("/login", "?next=/apps/abc?tab=env")).toBe("/apps/abc?tab=env");
    expect(signedInRedirect("/login", "?next=%2Foauth%2Fauthorize%3Fclient_id%3Dc1%26state%3Ds")).toBe("/oauth/authorize?client_id=c1&state=s");
  });
  it("never leaves the origin: every shape of an open redirect falls back to the dashboard", () => {
    for (const next of [
      "https://evil.example/x",
      "//evil.example/x",
      "/\\evil.example",
      "\\\\evil.example",
      "javascript:alert(1)",
      "data:text/html,x",
      "/\t/evil.example",
      "/\n//evil.example",
      "///evil.example",
      "http:evil.example",
      "evil.example",
      "",
    ]) {
      expect(signedInRedirect("/login", `?next=${encodeURIComponent(next)}`)).toBe("/dashboard");
    }
    expect(signedInRedirect("/login", `?next=${"/a".repeat(3000)}`)).toBe("/dashboard");
  });
  it("never loops: a ?next= that is a sign-in page itself is dropped", () => {
    for (const next of ["/login", "/login?next=/apps", "/register", "/forgot-password", "/reset-password?token=x", "/login/"]) {
      expect(signedInRedirect("/login", `?next=${encodeURIComponent(next)}`)).toBe("/dashboard");
    }
    // a page that merely starts with the same letters is not one
    expect(signedInRedirect("/login", "?next=/logins-report")).toBe("/logins-report");
  });
  it("an invitation goes to its page (accept it, or switch account), never to the dashboard that would drop it", () => {
    expect(signedInRedirect("/login", "?invite=Ab3_-x")).toBe("/invite/Ab3_-x");
    expect(signedInRedirect("/register", "?invite=Ab3_-x&next=/apps")).toBe("/invite/Ab3_-x");
  });
  it("a malformed invitation token is not carried into a path", () => {
    for (const bad of ["../x", "a/b", "a b", "a%2Fb", "x".repeat(201), "<s>"]) expect(signedInRedirect("/login", `?invite=${encodeURIComponent(bad)}`)).toBe("/dashboard");
  });
});
