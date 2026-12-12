import { safeNextPath } from "./safe-next";

/** The sign-in pages: with a live session there is nothing to do on them. (`/invite/[token]` is not one: it has its own signed-in view.) */
const AUTH_ENTRY = ["/login", "/register", "/forgot-password", "/reset-password"];

export const isAuthEntry = (path: string): boolean => AUTH_ENTRY.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));

/** An invitation token as the hub issues it (url-safe); anything else is not carried into a path. */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * Where a visitor WITH a live session goes when they open a sign-in page (`pathname`, `search` = `location.search`); null = stay on the page.
 *  - login, register, forgot-password: to the page `?next=` names, when it is a same-origin path that is not itself a sign-in page (that
 *    would loop), else to the dashboard;
 *  - the same with `?invite=<token>`: to that invitation's page, which knows what to do for a signed-in user (accept it, or switch account);
 *  - reset-password WITH a `?token=`: stays (a reset link is an action the visitor took on purpose); without a token it is the dead page it
 *    shows and goes to the dashboard like the others.
 * Every other page (`/invite/[token]`, `/oauth/authorize`, `/two-factor-setup`, `/verify-email`, `/welcome`) is not here: they work with a session.
 */
export function signedInRedirect(pathname: string, search: string): string | null {
  if (!isAuthEntry(pathname)) return null;
  const q = new URLSearchParams(search);
  if (pathname.startsWith("/reset-password") && q.get("token")) return null;
  const invite = q.get("invite");
  if (invite && INVITE_TOKEN.test(invite)) return `/invite/${invite}`;
  const next = safeNextPath(q.get("next"));
  if (next && isSameOriginPath(next) && !isAuthEntry(next.split(/[?#]/)[0])) return next;
  return "/dashboard";
}

/** The path really stays on this origin once a URL parser has read it (belt and braces over safeNextPath). */
function isSameOriginPath(path: string): boolean {
  try {
    return new URL(path, "http://same.origin.invalid").origin === "http://same.origin.invalid";
  } catch {
    return false;
  }
}
