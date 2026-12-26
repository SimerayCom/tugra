import { isPlural } from "./translate";

/** The text at a dotted key, for the tests that ask whether a key has one: a text with plural forms reads as its general form. */
export function textAt(tree: unknown, dotted: string): unknown {
  const v = dotted.split(".").reduce<unknown>((n, k) => (n && typeof n === "object" ? (n as Record<string, unknown>)[k] : undefined), tree);
  return isPlural(v) ? v.other : v;
}
