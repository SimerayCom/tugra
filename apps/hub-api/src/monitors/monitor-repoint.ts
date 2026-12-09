/**
 * A monitor that names a server by address (an IP in its URL, or `host:port`) has to follow the app when the app moves: the old server no
 * longer runs it. Pure. Only a target whose host IS one of the old addresses changes; a name (a domain) never does, because the app's
 * hostnames keep their meaning across the move (DNS is the owner's, or the move's, to repoint).
 */

const URL_TYPES = new Set(["HTTP", "KEYWORD"]);
const HOST_TYPES = new Set(["TCP", "PING"]);

const bare = (h: string): string => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h);
const bracket = (ip: string): string => (ip.includes(":") ? `[${ip}]` : ip);

/** The target with the old address swapped for the new one, or null when there is nothing to change. */
export function repointTarget(type: string, target: string, from: readonly string[], to: string): string | null {
  if (!to || from.length === 0) return null;
  const old = new Set(from.map((f) => f.toLowerCase()));
  if (URL_TYPES.has(type)) {
    let u: URL;
    try {
      u = new URL(target);
    } catch {
      return null;
    }
    if (!old.has(bare(u.hostname).toLowerCase())) return null;
    u.hostname = bracket(to);
    return u.toString() === `${u.protocol}//${u.host}/` && !target.endsWith("/") ? u.toString().slice(0, -1) : u.toString();
  }
  if (HOST_TYPES.has(type)) {
    const m = /^(\[[^\]]+\]|[^:\s]+)(?::(\d{1,5}))?$/.exec(target.trim());
    if (!m || !old.has(bare(m[1]).toLowerCase())) return null;
    return m[2] ? `${bracket(to)}:${m[2]}` : bracket(to);
  }
  return null;
}
