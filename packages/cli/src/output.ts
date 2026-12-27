import type { Row } from "./client";

export interface Column {
  key: string;
  header: string;
}

/** Names, messages and logs come from the hub and its servers, and go to this terminal without colours, cursor moves and other control characters. */
export function plain(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

/** The same for a text that belongs on one line: a name with a line break in it must not make a line of its own. */
export function oneLine(text: string): string {
  return plain(text).replace(/[\n\t]+/g, " ");
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  return oneLine(String(v));
}

/** Pretty-printed JSON (the `--json` output). */
export function formatJson(data: unknown): string {
  // JSON escapes only the first 32 of them; the parsed value is the same
  return JSON.stringify(data, null, 2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A plain aligned text table — no color/box dependencies. Defensive against a non-array input. */
export function formatTable(rows: Row[], columns: Column[]): string {
  if (!Array.isArray(rows) || rows.length === 0) return "(none)";
  const widths = columns.map((c) => Math.max(c.header.length, ...rows.map((r) => cell(r[c.key]).length)));
  const line = (cells: string[]) => cells.map((v, i) => v.padEnd(widths[i])).join("  ").replace(/\s+$/, "");
  const out = [line(columns.map((c) => c.header))];
  for (const r of rows) out.push(line(columns.map((c) => cell(r[c.key]))));
  return out.join("\n");
}

export function printJson(data: unknown): void {
  process.stdout.write(`${formatJson(data)}\n`);
}

export function printTable(rows: Row[], columns: Column[]): void {
  process.stdout.write(`${formatTable(rows, columns)}\n`);
}

export function printLine(text: string): void {
  process.stdout.write(`${plain(text)}\n`);
}

/** What an app or a test printed: as it is into a file or a pipe, without control characters on a terminal. */
export function printText(text: string): void {
  if (process.stdout.isTTY) printLine(text);
  else process.stdout.write(`${text}\n`);
}

/** One line of a plan, a status or a progress report. */
export function printRow(text: string): void {
  printLine(oneLine(text));
}

/** A line next to the output, on stderr. */
export function printNote(text: string): void {
  process.stderr.write(`${oneLine(text)}\n`);
}

export function printError(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`error: ${plain(msg)}\n`);
}
