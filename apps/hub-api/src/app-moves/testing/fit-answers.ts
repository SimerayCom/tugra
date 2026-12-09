/**
 * A healthy host's answer to the fit probe (move-preflight-probe.ts), derived from the script itself so any input shape is answered: Docker
 * 27, amd64, every asked tool present, nothing running, every asked image absent, every registry image served, hub and registries reachable.
 * `over` replaces single lines by their marker prefix (`TUGRA_FIT_DOCKER 19.3.0`).
 */
export function fitAnswer(script: string, over: Record<string, string> = {}): string {
  const lines: string[] = ["TUGRA_FIT_DOCKER 27.3.1", "TUGRA_FIT_ARCH amd64"];
  for (const m of script.matchAll(/echo "TUGRA_FIT_TOOL (\S+) 1"/g)) lines.push(`TUGRA_FIT_TOOL ${m[1]} 1`);
  if (script.includes("TUGRA_FIT_RUNNING NONE")) lines.push("TUGRA_FIT_RUNNING NONE");
  for (const m of script.matchAll(/echo "TUGRA_FIT_IMG (\S+) \$o"/g)) lines.push(`TUGRA_FIT_IMG ${m[1]} ABSENT`);
  for (const m of script.matchAll(/echo "TUGRA_FIT_REG (\S+) \$\(reg_check/g)) lines.push(`TUGRA_FIT_REG ${m[1]} OK`);
  if (script.includes("net_check hub")) lines.push("TUGRA_FIT_NET hub 200 0");
  for (const m of script.matchAll(/^net_check (?!hub)(\S+) '/gm)) lines.push(`TUGRA_FIT_NET ${m[1]} 401 0`);
  const out = lines.map((l) => Object.entries(over).find(([k]) => l.startsWith(k))?.[1] ?? l);
  return [...out, "TUGRA_FIT_END"].join("\n") + "\n";
}

export const isFitScript = (script: string): boolean => script.includes("TUGRA_FIT_END");
