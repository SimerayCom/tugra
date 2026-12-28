/** When an error that is known happens much more often than it used to. */
export const RISING = {
  /** Fewer in a day are never worth a message. */
  atLeast: 20,
  /** So many times the usual number of a day. */
  times: 5,
  /** The days before, of which the usual number is the average. */
  days: 7,
  /** An error that is known for less has no usual number yet. */
  knownFor: 3,
} as const;

/** `before`: how many on each of the days before, as far back as the error is known. Returns the usual number of a day, or null when it does not rise. */
export function risingOver(count: number, before: readonly number[]): number | null {
  if (count < RISING.atLeast || before.length < RISING.knownFor) return null;
  const usual = before.reduce((a, b) => a + b, 0) / before.length;
  return count >= RISING.times * usual ? usual : null;
}
