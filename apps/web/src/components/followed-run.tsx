"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { newRunKey } from "../lib/run-key";
import type { RunProgress } from "../lib/types";
import { OpProgress, ProgressView } from "./progress-view";
import { Btn } from "./ui";

const storeKey = (name: string) => `tugra.run.${name}`;
/** The hub writes a run down when its work begins; the preparation before that can take a while (a file is read, a server is asked). */
const NOT_YET_MS = 120_000;
const KEPT_MS = 24 * 3600_000;

interface Started {
  key: string;
  at: number;
}

const read = (name: string): Started | null => {
  try {
    const v = JSON.parse(window.localStorage.getItem(storeKey(name)) ?? "null") as Started | null;
    return v && typeof v.key === "string" && Date.now() - v.at < KEPT_MS ? v : null;
  } catch {
    return null;
  }
};
const write = (name: string, v: Started | null) => {
  try {
    if (v) window.localStorage.setItem(storeKey(name), JSON.stringify(v));
    else window.localStorage.removeItem(storeKey(name));
  } catch {
    /* storage blocked: the run is only followed while this page is open */
  }
};

export interface FollowedRunState {
  /** Name the next request; pass the answer to the call that sends it. */
  begin: () => string;
  /** The request failed. When the hub never began it (another run was in the way), the run followed before is followed again. */
  refused: () => void;
  forget: () => void;
  started: Started | null;
  view: RunProgress | null;
}

/**
 * Follow work that runs inside one long request, per `name` (what it is and which resource): the request carries an id of our own and the
 * hub answers how far it is. The id stays in localStorage, so a reload, or a proxy that gives up on the request, does not lose the run.
 */
export function useFollowedRun(name: string): FollowedRunState {
  const [started, setStarted] = useState<Started | null>(null);
  const before = useRef<Started | null>(null);
  useEffect(() => setStarted(read(name)), [name]);
  const q = useQuery({
    queryKey: ["run-progress", started?.key],
    queryFn: () => api.getRunProgress(started!.key),
    enabled: !!started,
    refetchInterval: (query) => ((query.state.data as RunProgress | undefined)?.finishedAt ? false : 1500),
    retry: false,
  });
  const forget = () => {
    write(name, null);
    setStarted(null);
  };
  const gone = !!started && q.isError && (q.error as { status?: number }).status === 404 && Date.now() - started.at > NOT_YET_MS;
  useEffect(() => {
    if (gone) forget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone]);
  return {
    begin: () => {
      before.current = started;
      const next = { key: newRunKey(), at: Date.now() };
      write(name, next);
      setStarted(next);
      return next.key;
    },
    refused: () => {
      const last = before.current;
      before.current = null;
      if (!last || q.data) return;
      write(name, last);
      setStarted(last);
    },
    forget,
    started,
    view: (started && q.data) || null,
  };
}

/** The live view of a followed run. Without a record yet it shows the moving bar while the request is out; a finished run stays until it is dismissed. */
export function FollowedRun({ run, title, pending }: { run: FollowedRunState; title: string; pending: boolean }) {
  const t = useT();
  const v = run.view;
  if (!v) return pending ? <OpProgress title={title} since={run.started?.at ?? null} /> : null;
  const live = !v.finishedAt;
  const single = v.items.length === 1;
  return (
    <div data-testid="followed-run" style={{ margin: "8px 0" }}>
      {(!live || !single) && <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", marginBottom: 4 }}>{title}</div>}
      <ProgressView
        title={live && single ? title : undefined}
        indeterminate={live && (single || v.total === 0)}
        keepOrder={!live}
        data={{
          items: v.items.map((i) => ({ ...i, result: i.state === "failed" && i.error ? { text: t("progressRun.state_failed"), tone: "bad" as const, detail: i.error } : null })),
          total: v.total,
          done: v.done,
          failed: v.failed,
          startedAt: v.startedAt,
          finishedAt: v.finishedAt,
        }}
        footer={
          live ? (
            <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "6px 0 0" }}>{t("progressRun.staysInHub")}</p>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 6 }}>
              {v.interrupted && <span role="alert" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("progressRun.interrupted")}</span>}
              {!pending && <Btn variant="ghost" onClick={run.forget}>{t("common.dismiss")}</Btn>}
            </div>
          )
        }
      />
    </div>
  );
}
