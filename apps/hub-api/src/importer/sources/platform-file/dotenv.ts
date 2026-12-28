/** One variable of a `.env` file. */
export interface DotenvRow {
  key: string;
  value: string;
}

/**
 * Read a `.env` file: `KEY=value`, an optional `export `, `#` comments, single quotes (literal) and double quotes (`\n`, `\r`, `\t`, `\\`, `\"`),
 * which may run over several lines. The last of two lines with the same name wins, as when a shell reads the file. `${OTHER}` stays as written.
 *
 * A key pasted without quotes puts pieces of the secret where names are expected, and names are shown. So an unquoted PEM block is read to its
 * end, and a line whose left side is no name is passed to `onBad` by its number only.
 */
export function parseDotenv(text: string, onBad: (line: number) => void = () => undefined): DotenvRow[] {
  const rows = new Map<string, string>();
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimStart();
    if (!line || line.startsWith("#")) continue;
    const body = line.replace(/^export[ \t]+/, "");
    const eq = body.indexOf("=");
    const key = body.slice(0, Math.max(eq, 0)).trim();
    const rest = body.slice(eq + 1).trimStart();
    if (!NAME.test(key) || (key.length >= 40 && /^=?\s*$/.test(rest))) {
      onBad(i + 1); // the second kind is a line of base64 with its padding
      continue;
    }
    if (rest.startsWith("-----BEGIN ") && !rest.includes("-----END ")) {
      const block = [rest.trimEnd()];
      while (i + 1 < lines.length) {
        block.push(lines[++i].trimEnd());
        if (lines[i].trimStart().startsWith("-----END ")) break;
      }
      rows.set(key, block.join("\n"));
      continue;
    }
    const quote = rest[0];
    if (quote !== '"' && quote !== "'") {
      rows.set(key, uncommented(rest));
      continue;
    }
    let part = rest.slice(1);
    let value = "";
    for (;;) {
      const end = readQuoted(part, quote);
      value += end.value;
      if (end.closed || i + 1 >= lines.length) break;
      value += "\n";
      part = lines[++i];
    }
    rows.set(key, value);
  }
  return [...rows].map(([key, value]) => ({ key, value }));
}

const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

/** A bare value ends at a `#` that follows a space. */
function uncommented(s: string): string {
  if (s.startsWith("#")) return "";
  const at = s.search(/[ \t]#/);
  return (at < 0 ? s : s.slice(0, at)).trimEnd();
}

function readQuoted(s: string, quote: string): { value: string; closed: boolean } {
  let value = "";
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === quote) return { value, closed: true };
    if (c === "\\" && quote === '"' && k + 1 < s.length) {
      const n = s[++k];
      value += n === "n" ? "\n" : n === "r" ? "\r" : n === "t" ? "\t" : n === "\\" || n === '"' ? n : `\\${n}`;
    } else value += c;
  }
  return { value, closed: false };
}
