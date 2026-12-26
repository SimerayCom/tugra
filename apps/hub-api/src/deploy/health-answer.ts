import { isMarkNonce } from "./build-cap";

/**
 * What the HTTP health check of an app from before the check was strict got from a new version. Up to then a version that gave no answer at
 * all passed, so such an app may never have had a working check. Its deploys go on as before, with a warning (`silent`), until a version
 * answers (`answered`); from then on the app is judged like a new one, whose deploy fails without an answer.
 */
export type HealthAnswer = "answered" | "silent";

export const HEALTH_ANSWER_RE = /^TUGRA_HEALTH=(answered|silent):([0-9a-f]{16,64})\s*$/;

/** Shell test: the container `target` runs and is not between two restarts. */
export const steadyTest = (target: string): string => `[ "$(docker inspect --format '{{.State.Running}} {{.State.Restarting}}' ${target} 2>/dev/null)" = "true false" ]`;

/**
 * After the gate (`healthy`, `silent` = some attempt got no answer): let a running version without an answer through, and say which it was.
 * `lenient` false: the check has always been strict for this app (an exact status or a text was never met by silence); only a pass is named.
 */
export function healthAnswerLines(target: string, nonce: string | null | undefined, lenient: boolean): string[] {
  const mark = (a: HealthAnswer) => (isMarkNonce(nonce) ? [`  echo "TUGRA_HEALTH=${a}:${nonce}"`] : []);
  return [
    'if [ "$healthy" = 1 ]; then',
    "  :",
    ...mark("answered"),
    ...(lenient
      ? [
          `elif [ "$silent" = 1 ] && ${steadyTest(target)}; then`,
          "  healthy=1",
          '  echo "TUGRA: warning: the new version did not pass its health check (last answer: $code, 000 means none). It goes live, as before, because this app is older than the strict check. Set the path and port the app answers on, or turn the check off."',
          ...mark("silent"),
        ]
      : []),
    "fi",
  ];
}

/** The last answer a deploy's output names, with this deploy's own nonce only (a build cannot know it). */
export function parseHealthAnswer(output: string, nonce: string | null | undefined): HealthAnswer | null {
  if (!isMarkNonce(nonce)) return null;
  const lines = (output ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = HEALTH_ANSWER_RE.exec(lines[i]);
    if (m && m[2] === nonce) return m[1] as HealthAnswer;
  }
  return null;
}

/** What a deploy that went live changes on the app row. No answer named: another kind of check judged it, or none did (a rollback, a cluster), so an earlier warning is not about it. */
export function healthAnswerRecord(answer: HealthAnswer | null, warned: boolean, now: Date = new Date()): { healthSilentAllowed?: false; healthSilentAt?: Date | null } {
  if (answer === "answered") return { healthSilentAllowed: false, healthSilentAt: null };
  if (answer === "silent") return { healthSilentAt: now };
  return warned ? { healthSilentAt: null } : {};
}
