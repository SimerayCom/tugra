"use client";

import { useState } from "react";

type Query = { data: unknown; error: unknown; errorUpdatedAt: number; refetch: () => unknown };

/**
 * Why there is nothing to show yet. A page that polls asks again by itself, and each time the query forgets its error: the message would
 * blink, and close the details somebody is reading. It stays until there is an answer, or until the person asks again.
 */
export function useLoadError(q: Query): { error: unknown; retry: () => void } {
  const [kept, setKept] = useState<{ error: unknown; at: number } | null>(null);
  const [askedAfter, setAskedAfter] = useState(0);
  if (q.error && kept?.at !== q.errorUpdatedAt) setKept({ error: q.error, at: q.errorUpdatedAt });
  // never failed = nothing to say, also when the page moved on to another question that has no answer yet
  const failed = q.data === undefined && q.errorUpdatedAt > 0 && q.errorUpdatedAt !== askedAfter;
  return {
    error: failed ? (q.error ?? kept?.error ?? null) : null,
    retry: () => {
      setAskedAfter(q.errorUpdatedAt);
      void q.refetch();
    },
  };
}
