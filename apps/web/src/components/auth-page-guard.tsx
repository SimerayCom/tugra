"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useAuth } from "../lib/auth";
import { isAuthEntry, signedInRedirect } from "../lib/auth-redirect";
import { CenteredSpinner } from "./shell";

/**
 * The sign-in pages of a visitor who already has a session send them on (see signedInRedirect). The session is the one the app itself uses:
 * the AuthProvider asks the hub who the cookie belongs to, so an expired or revoked cookie answers "nobody" here and the form shows, the same
 * answer the signed-in area (`(app)/layout.tsx`) acts on in the other direction: the two never disagree, so they cannot bounce a visitor
 * between them. (A server-side redirect cannot do this: the cookie is httpOnly and only the hub can say whether it is still good.)
 */
export function AuthPageGuard({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  // the query string is read after mount (the server render has none), so the first client render is the server's: no hydration mismatch
  const [search, setSearch] = useState<string | null>(null);
  useEffect(() => setSearch(window.location.search), [pathname]);
  const target = search === null ? null : signedInRedirect(pathname, search);
  const leaving = !loading && !!user && target !== null;

  useEffect(() => {
    if (leaving && target) router.replace(target);
  }, [leaving, target, router]);

  // On a sign-in page nothing shows until the session is known (no form flashes at a signed-in visitor), and nothing while the redirect runs.
  if (isAuthEntry(pathname) && (loading || search === null || leaving)) return <CenteredSpinner />;
  return <>{children}</>;
}
