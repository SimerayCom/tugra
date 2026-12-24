// Mode and owner of a listing entry, for display. Every field is optional: an older agent sends none of them, and a
// missing owner is shown as nothing (never as 0 or root).

/** A user/group name from a container, made safe to show: control/format characters stripped, over-long dropped. */
function cleanName(name: string | undefined): string | undefined {
  const s = name?.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return s && s.length <= 64 ? s : undefined;
}

/** "user:group", a name where one is known and the number otherwise; undefined when the ids are unknown. */
export function ownerLabel(e: { uid?: number; gid?: number; uname?: string; gname?: string }): string | undefined {
  if (typeof e.uid !== "number" || typeof e.gid !== "number") return undefined;
  return `${cleanName(e.uname) ?? e.uid}:${cleanName(e.gname) ?? e.gid}`;
}

const TYPE_CHAR = { file: "-", dir: "d", symlink: "l", other: "?" } as const;

/**
 * `ls` style mode ("drwxrwsr-t") with the octal value. Without `perm` (older agent) the setuid/setgid/sticky bits are
 * unknown, so only the rwx letters of `mode` are shown and no octal is claimed.
 */
export function modeLabel(e: { type: keyof typeof TYPE_CHAR; mode: string; perm?: string }): { text: string; octal?: string } | undefined {
  const octal = e.perm && /^[0-7]{4}$/.test(e.perm) ? e.perm : undefined;
  if (!octal) {
    const rwx = /[-r][-w][-x][-r][-w][-x][-r][-w][-x]$/.exec(e.mode ?? "")?.[0];
    return rwx ? { text: TYPE_CHAR[e.type] + rwx } : undefined;
  }
  const v = parseInt(octal, 8);
  const triplet = (shift: number, special: number, letter: string) => {
    const x = (v >> shift) & 1;
    const last = v & special ? (x ? letter : letter.toUpperCase()) : x ? "x" : "-";
    return `${(v >> shift) & 4 ? "r" : "-"}${(v >> shift) & 2 ? "w" : "-"}${last}`;
  };
  return { text: TYPE_CHAR[e.type] + triplet(6, 0o4000, "s") + triplet(3, 0o2000, "s") + triplet(0, 0o1000, "t"), octal };
}
