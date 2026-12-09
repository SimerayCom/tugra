/**
 * Test helper: a fake agent's answer to a backup script, carrying the size record of the nonce that script was built with (the hub makes a
 * fresh nonce per run, so a fixed output string cannot stand in for it). Not used by the app.
 */
export function sizeRecordFor(script: string, bytes: string | number | bigint): string {
  const m = /TUGRA_BACKUP_SIZE\.([0-9a-f]+)=/.exec(script);
  if (!m) throw new Error("the script carries no size record");
  return `\nTUGRA_BACKUP_SIZE.${m[1]}=${bytes}\n`;
}

/** An agent that runs the script successfully and reports `bytes`; `before` is what the run said ahead of its record. */
export function sized(bytes: string | number | bigint, before = ""): (...args: unknown[]) => Promise<{ exitCode: number; output: string }> {
  return (...args: unknown[]) => Promise.resolve({ exitCode: 0, output: `${before}${sizeRecordFor(String(args[1]), bytes)}` });
}
