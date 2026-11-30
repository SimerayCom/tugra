import { createHash } from "node:crypto";
import { CENSUS_CHUNK_BYTES } from "./inplace-guard";

/**
 * For the "nothing of Coolify's is ever removed" specs: the only removals a takeover script may hold are of Tugra's OWN containers (the guard
 * and a volume pin), each behind a check of its Tugra label. Those are taken out of the text here, and only when that check is in the same
 * script; anything else that removes stays for the spec to find.
 */
export function ownRemovals(script: string): string {
  let s = script;
  if (s.includes(`[ "$old" = 'coolify-guard' ]`) || s.includes(`[ "$role" = 'coolify-guard' ]`)) s = s.replace(/docker rm -f tugra-coolify-guard/g, "");
  if (s.includes(`[ "$have" = "volume-pin|$1" ]`)) s = s.replace(/docker rm "\$2"/g, "");
  if (s.includes(`[ "$have" = "image-pin|$1" ]`)) s = s.replace(/docker rm "\$2"/g, "");
  // the local tags of the exact images: only a tag that names the very image id recorded is ever removed (a name only, never forced)
  if (s.includes("rm1() {") && s.includes(`[ "$cur" = "$1" ] ||`)) s = s.replace(/docker rmi "\$2"/g, "");
  return s;
}

/**
 * A box's side of the census exchange for specs: the snapshot script gets the head (and the whole census when it fits one command); a larger
 * one is kept by its token and handed out page by page. `null` for a script that is not part of the census.
 */
export class CensusReplies {
  private snaps = new Map<string, Buffer>();
  /** How many page reads were answered. */
  pages = 0;
  reply(script: string, text: () => string): string | null {
    const token = /\/tmp\/tugra-census-([0-9a-f]+)'/.exec(script)?.[1];
    if (!token) return null;
    if (script.includes("TUGRA_IP_BOX_END")) {
      const buf = Buffer.from(text(), "latin1");
      const head = `TUGRA_IP_BOXS|${buf.length}|${createHash("sha256").update(buf).digest("hex")}`;
      if (buf.length <= CENSUS_CHUNK_BYTES) return [head, "TUGRA_IP_BOXB", buf.toString("base64"), "TUGRA_IP_BOXB_END"].join("\n");
      this.snaps.set(token, buf);
      return head;
    }
    if (script.includes("TUGRA_IP_BOXPG")) {
      const buf = this.snaps.get(token);
      if (!buf) return "TUGRA_IP_BOXPG|gone";
      this.pages += 1;
      const off = Number(/tail -c \+(\d+)/.exec(script)?.[1] ?? "1") - 1;
      if (/^rm -f "\$F"$/m.test(script)) this.snaps.delete(token);
      return [`TUGRA_IP_BOXPG|${off}`, buf.subarray(off, off + CENSUS_CHUNK_BYTES).toString("base64"), "TUGRA_IP_BOXPG_END"].join("\n");
    }
    if (/^rm -f '\/tmp\/tugra-census-/m.test(script)) {
      this.snaps.delete(token);
      return "";
    }
    return null;
  }
}
