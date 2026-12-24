/**
 * What a `docker run` option can make Docker answer to, read the way Docker itself reads it. Pure leaf (no imports), used by the options gate
 * (docker-options-safety.ts) so that EVERY option that can register a DNS name goes through ONE parser: the reserved-name rule
 * (reserved-names.ts) must judge the names Docker will use, not what a regular expression guesses at.
 *
 * `--network` is the one that needs a real parser. Docker reads its value with `opts.NetworkOpt.Set` (docker/cli, cli/opts/network.go):
 *  - when the text contains `\w+=\w+` anywhere it is the LONG form: a CSV record read by Go's `encoding/csv` (a field may be quoted:
 *    `"alias=x"`; a quote inside an unquoted field, or text after a closing quote, is an error);
 *  - each field is lowercased, cut at the FIRST `=`, and its key and value are trimmed; `name` is the network, `alias` (any number of times)
 *    a DNS name the container gets on it; any other key is some other attachment setting; a field with no `=` or an empty key is an error;
 *  - otherwise the whole text is the network's name (the short form).
 * An unreadable long form is refused here (Docker would refuse it as well): never "no alias found".
 *
 * Docker does its lowercasing and trimming with Go's Unicode rules, which JavaScript does not share outside ASCII (see the plain-name
 * grammar in reserved-names.ts). So a `--network` value is read only when it is printable ASCII, where both languages agree byte for
 * byte, and a field key Docker does not know is refused as Docker refuses it. Every name the flags below carry is then judged by the
 * gate on the grammar and on its canonical form ({@link dockerFlagNameUse}).
 */

export interface NetworkOpt {
  /** The network (or mode such as `host`, `container:<id>`) the container joins; lower-cased in the long form, as Docker does. */
  target: string;
  /** The DNS names the container asks for on it (lower-cased). */
  aliases: string[];
}

export class DockerOptionSyntaxError extends Error {}

const LONG_FORM = /\w+=\w+(,\w+=\w+)*/;
/** Printable ASCII and the space: the only text whose case and space rules Go and JavaScript share. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
/** The field keys docker/cli knows (`opts.NetworkOpt.Set`); any other key is an error there, and here. */
const NETWORK_KEYS: ReadonlySet<string> = new Set(["name", "alias", "ip", "ip6", "link-local-ip", "driver-opt", "mac-address", "gw-priority"]);

/**
 * Go's `encoding/csv` for ONE record (no `LazyQuotes`, no `TrimLeadingSpace`). A line break is refused: a quoted word can hold one, and
 * Docker would read the first line only, so what stands after it must not count here either.
 */
export function csvRecord(text: string): string[] {
  if (/[\r\n]/.test(text)) throw new DockerOptionSyntaxError("a line break");
  const fields: string[] = [];
  let i = 0;
  for (;;) {
    let field = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q === -1) throw new DockerOptionSyntaxError('extraneous or missing " in quoted-field');
        field += text.slice(i, q);
        if (text[q + 1] === '"') {
          field += '"';
          i = q + 2;
          continue;
        }
        i = q + 1;
        break;
      }
      if (i < text.length && text[i] !== ",") throw new DockerOptionSyntaxError('extraneous or missing " in quoted-field');
    } else {
      const c = text.indexOf(",", i);
      const end = c === -1 ? text.length : c;
      field = text.slice(i, end);
      if (field.includes('"')) throw new DockerOptionSyntaxError('bare " in non-quoted field');
      i = end;
    }
    fields.push(field);
    if (i >= text.length) return fields;
    i++; // the comma
    if (i >= text.length) {
      fields.push(""); // a trailing comma leaves one empty field, like Go
      return fields;
    }
  }
}

/** Docker's reading of a `--network` / `--net` value. Throws {@link DockerOptionSyntaxError} where Docker would refuse the value. */
export function parseNetworkOpt(value: string): NetworkOpt {
  if (!PRINTABLE_ASCII.test(value)) {
    throw new DockerOptionSyntaxError("only printable ASCII is accepted (Docker lowercases and trims this value with Go's Unicode rules)");
  }
  if (!LONG_FORM.test(value)) return { target: value, aliases: [] };
  let target = "";
  const aliases: string[] = [];
  for (const field of csvRecord(value)) {
    const lower = field.toLowerCase();
    const eq = lower.indexOf("=");
    if (eq === -1 || lower.slice(0, eq).trim() === "") throw new DockerOptionSyntaxError(`invalid field "${field}": it must be a key=value pair`);
    const key = lower.slice(0, eq).trim();
    const val = lower.slice(eq + 1).trim();
    if (!NETWORK_KEYS.has(key)) throw new DockerOptionSyntaxError(`invalid field key "${key}"`);
    if (key === "name") target = val;
    else if (key === "alias") aliases.push(val);
  }
  if (target === "") throw new DockerOptionSyntaxError("network name/id is not specified");
  return { target, aliases };
}

/** The field keys docker/cli knows for `--mount` (`opts.MountOpt.Set`); any other key is an error there, and here. */
const MOUNT_KEYS: ReadonlySet<string> = new Set([
  "type", "source", "src", "target", "dst", "destination", "readonly", "ro", "consistency",
  "bind-propagation", "bind-nonrecursive", "bind-recursive", "bind-create-src",
  "volume-subpath", "volume-nocopy", "volume-label", "volume-driver", "volume-opt",
  "image-subpath", "tmpfs-size", "tmpfs-mode",
]);
/** The keys that may stand without a value. */
const MOUNT_FLAG_KEYS: ReadonlySet<string> = new Set(["readonly", "ro", "volume-nocopy", "bind-nonrecursive", "bind-create-src"]);

/**
 * Docker's reading of a `--mount` value: ONE CSV record (a field may be quoted: `"source=/"`), each field cut at the first `=`, the key
 * lowercased. Every field is returned, a repeated key included, so the gate judges each of them and never the one it guesses Docker keeps.
 * Throws {@link DockerOptionSyntaxError} where Docker would refuse the value.
 */
export function parseMountOpt(value: string): { key: string; value: string }[] {
  return csvRecord(value.trim()).map((field) => {
    const eq = field.indexOf("=");
    const name = eq === -1 ? field : field.slice(0, eq);
    const val = eq === -1 ? "" : field.slice(eq + 1);
    if (name !== name.trim() || val !== val.trim()) throw new DockerOptionSyntaxError("a --mount field cannot have a space at its ends");
    const key = name.toLowerCase();
    if (!MOUNT_KEYS.has(key)) throw new DockerOptionSyntaxError(`unknown field "${key}"`);
    if (eq === -1 && !MOUNT_FLAG_KEYS.has(key)) throw new DockerOptionSyntaxError(`field "${key}" must be a key=value pair`);
    return { key, value: val };
  });
}

/**
 * The names a `docker run` flag carries, for the flags that carry one (null for any other flag):
 *  - `answers`: names Docker's DNS will answer to for OTHER containers (an alias, the hostname, the container name, a link): each
 *    must be a plain name and not a reserved one;
 *  - `plain`: names that only shape the container's own view (the network it joins, its domain, a DNS search domain, a host of its
 *    own hosts file): each must still be a plain name, so that no value outside the grammar reaches Docker at all.
 * Throws {@link DockerOptionSyntaxError} where the value cannot be read as Docker reads it.
 */
export function dockerFlagNameUse(flag: string, value: string): { answers: string[]; plain: string[] } | null {
  switch (flag) {
    case "--network":
    case "--net": {
      const { target, aliases } = parseNetworkOpt(value);
      // `container:<name|id>` joins another container's namespace (judged by the namespace rule); the part after it is a name
      return { answers: aliases, plain: [target.startsWith("container:") ? target.slice("container:".length) : target] };
    }
    case "--network-alias":
    case "--net-alias":
    case "--hostname":
    case "-h":
    case "--name":
      return { answers: [value], plain: [] };
    case "--link": {
      // docker's ParseLink: `name` or `name:alias`; more than one `:` is an error. Its `/name:/container/alias` form (what an inspected
      // HostConfig carries) is not a plain name and is refused by the grammar rather than re-implemented.
      const parts = value.split(":");
      if (parts.length > 2) throw new DockerOptionSyntaxError("bad format for links");
      return { answers: parts, plain: [] };
    }
    case "--add-host": {
      // `host:ip` or `host=ip` (an IPv6 address carries `:` itself, so the host ends at the first separator)
      const eq = value.indexOf("=");
      const cut = eq !== -1 ? eq : value.indexOf(":");
      if (cut === -1 || !/^[\x21-\x7e]+$/.test(value.slice(cut + 1))) throw new DockerOptionSyntaxError("an extra host is host:ip");
      return { answers: [], plain: [value.slice(0, cut)] };
    }
    case "--domainname":
      return { answers: [], plain: [value] };
    case "--dns-search":
      return { answers: [], plain: value === "." ? [] : [value] }; // `.` is Docker's "no search domain"
    default:
      return null;
  }
}

/**
 * The DNS names a `docker run` flag asks Docker to answer to, for the flags that can (null for any other flag):
 *  - `--network` / `--net`: every `alias=` of the long form;
 *  - `--network-alias` / `--net-alias`, `--hostname` / `-h`, `--name`: the value;
 *  - `--link container[:alias]`: both halves.
 * `--add-host` and `--domainname` register nothing for OTHER containers (an entry of the container's own hosts file; a suffix Docker's DNS
 * does not answer for), so they name nothing here: stated in one place, tested against a real Docker.
 */
export function dockerFlagNames(flag: string, value: string): string[] | null {
  switch (flag) {
    case "--network":
    case "--net":
      return parseNetworkOpt(value).aliases;
    case "--network-alias":
    case "--net-alias":
    case "--hostname":
    case "-h":
    case "--name":
      return [value];
    case "--link":
      return value.split(":");
    case "--add-host":
    case "--domainname":
      return [];
    default:
      return null;
  }
}

/**
 * The value of a `docker run` flag as Tugra writes it on the command line. A `--mount` or a long `--network` is written again from the
 * fields the gate judged, quoted only where Go's reader needs it, so nothing but those fields reaches Docker. A value that cannot be read
 * stays as it is: the gate has refused it, and for an app the owner allowed host-level options Docker gives the answer.
 */
export function canonicalOptionValue(flag: string, value: string): string {
  const mount = flag === "--mount";
  if (!mount && !((flag === "--network" || flag === "--net") && LONG_FORM.test(value))) return value;
  try {
    return csvRecord(mount ? value.trim() : value)
      .map((f) => (/[",]|^\s/.test(f) ? `"${f.replace(/"/g, '""')}"` : f))
      .join(",");
  } catch (e) {
    if (e instanceof DockerOptionSyntaxError) return value;
    throw e;
  }
}
