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
 */

export interface NetworkOpt {
  /** The network (or mode such as `host`, `container:<id>`) the container joins; lower-cased in the long form, as Docker does. */
  target: string;
  /** The DNS names the container asks for on it (lower-cased). */
  aliases: string[];
}

export class DockerOptionSyntaxError extends Error {}

const LONG_FORM = /\w+=\w+(,\w+=\w+)*/;

/** Go's `encoding/csv` for ONE record (no `LazyQuotes`, no `TrimLeadingSpace`, no newlines: a token never holds one). */
function csvRecord(text: string): string[] {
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
  if (!LONG_FORM.test(value)) return { target: value, aliases: [] };
  let target = "";
  const aliases: string[] = [];
  for (const field of csvRecord(value)) {
    const lower = field.toLowerCase();
    const eq = lower.indexOf("=");
    if (eq === -1 || lower.slice(0, eq).trim() === "") throw new DockerOptionSyntaxError(`invalid field "${field}": it must be a key=value pair`);
    const key = lower.slice(0, eq).trim();
    const val = lower.slice(eq + 1).trim();
    if (key === "name") target = val;
    else if (key === "alias") aliases.push(val);
  }
  if (target === "") throw new DockerOptionSyntaxError("network name/id is not specified");
  return { target, aliases };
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
