import type { AppRestart } from "./types";

const KEYS = { WAITING: "runAppWaiting", STARTED: "runAppStarted", DOWN: "runAppDown", CLOSED: "runAppClosed", SKIPPED: "runAppSkipped" } as const satisfies Record<AppRestart, string>;

/** The text (in the `databases` namespace) for what became of the containers a volume backup stopped. */
export const appRestartKey = (s: AppRestart): (typeof KEYS)[AppRestart] => KEYS[s];

/** The app may still be down: said on the backup's row, not only in its details. A run that is still going says nothing yet. */
export const mayBeDown = (b: { status: string; appRestart?: AppRestart | null }): boolean => b.appRestart === "DOWN" || (b.appRestart === "WAITING" && b.status !== "RUNNING");
