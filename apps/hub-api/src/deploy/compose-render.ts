import { createHash } from "node:crypto";

/**
 * How a rendered compose stack travels from an agent command to the hub.
 *
 * The output of a finished command is cut at 64 KiB by the agent, which a stack of about 48 KB already passes as base64. The live chunks of the
 * command are not cut, so the hub reads those. Nothing that is collected here is logged: it holds every interpolated value.
 */

// Markers the hub parses out of the render script's output. The rendered YAML is base64-wrapped so its
// content can't collide with them; the sha256 is computed over the exact rendered bytes on the agent.
export const COMPOSE_RENDERED_MARKER = "TUGRA_COMPOSE_RENDERED_B64=";
export const COMPOSE_SHA_MARKER = "TUGRA_COMPOSE_SHA=";
/** Says how many bytes of YAML follow, so that a payload that did not arrive whole can be told from one that was never sent. */
export const COMPOSE_BYTES_MARKER = "TUGRA_COMPOSE_RENDERED_BYTES=";

/**
 * The largest rendered stack the hub takes in. The agent's side refuses a larger one before it sends any of it. The hub parses the stack several
 * times on its event loop, so this also bounds how long one deploy can hold the hub.
 */
export const MAX_RENDERED_COMPOSE_BYTES = 512 * 1024;

/** Room for the payload (base64 is a third larger) and for what the clone prints before it. */
const MAX_COLLECTED_CHARS = Math.ceil((MAX_RENDERED_COMPOSE_BYTES * 4) / 3) + 512 * 1024;

/**
 * The shell steps that hand a rendered stack (in the shell variable `v`) to the hub: its size, the YAML as one base64 line, its sha256.
 * `refuse` turns a message (text for shell double quotes) into the command that ends the script; it is used for a stack above the limit.
 */
export function renderedPayloadSteps(v: string, refuse: (message: string) => string): string[] {
  const value = `printf %s "$${v}"`;
  return [
    `TUGRA_BYTES=$(${value} | wc -c | tr -d ' ')`,
    `[ "$TUGRA_BYTES" -le ${MAX_RENDERED_COMPOSE_BYTES} ] || ${refuse(`TUGRA: the rendered compose is $TUGRA_BYTES bytes, above the limit of ${MAX_RENDERED_COMPOSE_BYTES} bytes`)}`,
    `printf '%s%s\\n' "${COMPOSE_BYTES_MARKER}" "$TUGRA_BYTES"`,
    `printf '%s%s\\n' "${COMPOSE_RENDERED_MARKER}" "$(${value} | base64 | tr -d '\\n')"`,
    `printf '%s%s\\n' "${COMPOSE_SHA_MARKER}" "$(${value} | sha256sum | cut -d' ' -f1)"`,
  ];
}

/** Parse the render script's markers out of the agent output: the rendered compose YAML (decoded) and its
 *  sha256. Returns null if either marker is missing/malformed (fail-closed — the caller refuses to deploy). */
export function parseRenderedCompose(output: string): { compose: string; sha: string } | null {
  const b64Line = firstMarker(output, COMPOSE_RENDERED_MARKER);
  const shaLine = firstMarker(output, COMPOSE_SHA_MARKER);
  if (!b64Line || !shaLine) return null;
  if (!/^[0-9a-f]{64}$/.test(shaLine)) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64Line)) return null;
  let compose: string;
  try {
    compose = Buffer.from(b64Line, "base64").toString("utf8");
  } catch {
    return null;
  }
  if (!compose) return null;
  // Defense-in-depth: the sha the hub locks on MUST be the digest of the exact bytes it validated, so verify
  // the decoded YAML hashes to the reported sha (a tampered/truncated transport is then caught here).
  if (createHash("sha256").update(compose, "utf8").digest("hex") !== shaLine) return null;
  return { compose, sha: shaLine };
}

export type RenderedComposeRead = { compose: string; sha: string; problem?: undefined } | { problem: string };

/** Takes a rendered stack in from a running agent command: pass `onChunk` to the command, then call `read` with its finished output. */
export class RenderedComposeReader {
  private readonly parts: string[] = [];
  private size = 0;

  readonly onChunk = (chunk: string): void => {
    if (this.size > MAX_COLLECTED_CHARS) return;
    this.size += chunk.length;
    this.parts.push(chunk);
  };

  /** The value of a `MARKER=` line of the command, from the live chunks or else the finished output. */
  line(marker: string, finalOutput: string): string | null {
    return firstMarker(this.parts.join(""), marker) ?? firstMarker(finalOutput, marker);
  }

  /**
   * The stack, or why it could not be read (a sentence without any of its content). The finished output only stands in for the chunks when they
   * do not hold the stack. Either way it is used only when its sha256 is the one the agent computed.
   */
  read(finalOutput: string): RenderedComposeRead {
    const live = this.parts.join("");
    const whole = parseRenderedCompose(live) ?? parseRenderedCompose(finalOutput);
    if (whole) return whole;
    const seen = firstMarker(live, COMPOSE_BYTES_MARKER) !== null ? live : finalOutput;
    const announced = firstMarker(seen, COMPOSE_BYTES_MARKER);
    if (announced === null || !/^\d{1,9}$/.test(announced)) {
      return { problem: "the server returned no rendered compose; check the compose path and that the file is valid" };
    }
    const bytes = Number(announced);
    const arrived = Math.min(bytes, payloadBytes(firstMarker(seen, COMPOSE_RENDERED_MARKER) ?? ""));
    if (arrived < bytes || firstMarker(seen, COMPOSE_SHA_MARKER) === null) {
      return { problem: `the rendered compose is ${kb(bytes)}, but only ${kb(arrived)} of it arrived from the server; deploy again, and check the server's connection if it happens again` };
    }
    return { problem: `the rendered compose (${kb(bytes)}) arrived damaged: its digest is not the one the server computed; deploy again` };
  }
}

const kb = (bytes: number): string => `${Math.ceil(bytes / 1024)} KB`;

/** How many bytes the base64 at the start of `text` stands for. */
function payloadBytes(text: string): number {
  const run = /^[A-Za-z0-9+/]*/.exec(text)![0];
  return Math.floor((run.length * 3) / 4);
}

/** The value of the first `MARKER=...` line in the output (anchored at a line start). */
function firstMarker(output: string, marker: string): string | null {
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (t.startsWith(marker)) return t.slice(marker.length).trim();
  }
  return null;
}
