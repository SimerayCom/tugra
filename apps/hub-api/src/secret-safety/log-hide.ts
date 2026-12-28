import { concatMap, endWith, filter, from, map, type Observable } from "rxjs";
import type { DeployLogEvent } from "../agent-gateway/deploy-log.hub";
import type { LogStreamEvent } from "../agent-gateway/log-stream.service";
import { maskLogText } from "../applications/log-mask";
import { maskedMatch } from "./write-only";

/** A live container log with the write-only values hidden. Each event is one line. `hide` null: the stream as it is. */
export function hideInLogStream(stream: Observable<LogStreamEvent>, hide: readonly string[] | null, search = ""): Observable<LogStreamEvent> {
  if (!hide) return stream;
  return stream.pipe(
    map((e) => (typeof e.chunk === "string" ? { ...e, chunk: maskedMatch(e.chunk, hide, search) } : e)),
    // a line that matched the search only inside a hidden value is left out: showing it would tell that the text is in there
    filter((e): e is LogStreamEvent => e.chunk !== null),
  );
}

/** Text without a line end is held back up to here; a longer one goes out in pieces that overlap by nothing a value could hide in. */
const HOLD_MAX = 64 * 1024;

/** A live deploy log with the write-only values hidden. Its events are cut anywhere, so text is held until its line is complete. */
export function hideInDeployStream(stream: Observable<DeployLogEvent>, hide: readonly string[] | null): Observable<DeployLogEvent> {
  if (!hide) return stream;
  const longest = hide.reduce((n, v) => Math.max(n, v.length), 0);
  const END = Symbol("end");
  let held = "";
  const chunk = (text: string): DeployLogEvent[] => (text ? [{ type: "chunk", data: maskLogText(text, hide) }] : []);
  return stream.pipe(
    endWith(END),
    concatMap((e) => {
      if (typeof e === "symbol") {
        const rest = held;
        held = "";
        return from(chunk(rest));
      }
      if (e.type !== "chunk") {
        const rest = held;
        held = "";
        return from([...chunk(rest), e]);
      }
      held += e.data;
      let cut = held.lastIndexOf("\n") + 1;
      if (held.length - cut > HOLD_MAX) {
        // a line that long: everything but the part a value may still be arriving in, after the text so far was masked as one piece
        const safe = maskLogText(held, hide);
        cut = 0;
        const out = safe.slice(0, Math.max(0, safe.length - longest));
        held = safe.slice(out.length);
        return from(out ? [{ type: "chunk" as const, data: out }] : []);
      }
      const ready = held.slice(0, cut);
      held = held.slice(cut);
      return from(chunk(ready));
    }),
  );
}
