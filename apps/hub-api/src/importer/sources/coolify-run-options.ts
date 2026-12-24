/**
 * Coolify's "custom Docker run options" as Coolify itself applies them (`convertDockerRunToCompose`, bootstrap/helpers/docker.php): the text
 * is matched with one regular expression and only about fifteen options reach the container, each with the value that expression cut out
 * (a value stops at the first `-`). Everything else (`-e`, `-v`, `--network`, `--memory`, `--label`, `--add-host`, `--user`, `--tmpfs`, ...)
 * never applied on Coolify. Tugra applies exactly the same: the options Coolify honours, with the values Coolify gave them, as `docker run`
 * flags. Pure; the text is never logged (it can hold a secret), only option NAMES are returned for what is dropped.
 */

/** The options Coolify maps to its compose file (the `$mapping` of convertDockerRunToCompose). */
const MAPPED = ["--cap-add", "--cap-drop", "--security-opt", "--sysctl", "--device", "--init", "--ulimit", "--privileged", "--ip", "--ip6", "--shm-size", "--dns", "--gpus", "--hostname", "--entrypoint"] as const;
type Mapped = (typeof MAPPED)[number];
const isMapped = (o: string): o is Mapped => (MAPPED as readonly string[]).includes(o);

const shellWord = (v: string): string => (/^[A-Za-z0-9_./:=,@%+-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`);

/**
 * The run options Coolify applies, as a `docker run` flag string (each value quoted when it needs to be), plus the NAMES of the options in the
 * text Coolify never applied. An empty `flags` = nothing Coolify applied.
 */
export function coolifyEffectiveRunOptions(raw: string): { flags: string; ignored: string[]; unsupported: string[] } {
  const text = raw ?? "";
  const values = new Map<Mapped, string[] | true>();
  const ignored = new Set<string>();
  const unsupported = new Set<string>();
  for (const m of text.matchAll(/(--\w+(?:-\w+)*)(?:\s|=)?([^\s-]+)?/g)) {
    const option = m[1];
    if (!isMapped(option)) {
      ignored.add(option);
      continue;
    }
    if (option === "--gpus") {
      // the whole text is searched, so Docker's quoted forms ('"device=0,1"', "2") read the same as the bare ones
      const d = /device=([0-9A-Za-z-,]+)/.exec(text)?.[1];
      const n = /--gpus(?:=|\s+)["']*([1-9]\d*)(?=["'\s]|$)/.exec(text)?.[1];
      const list = (values.get(option) as string[] | undefined) ?? [];
      values.set(option, [...new Set([...list, d ? `device=${d}` : (n ?? "all")])]);
      continue;
    }
    if (option === "--hostname") {
      const h = /--hostname(?:=|\s+)([^\s]+)/.exec(text)?.[1];
      if (h && h.trim()) values.set(option, [...new Set([...((values.get(option) as string[] | undefined) ?? []), h])]);
      continue;
    }
    if (option === "--entrypoint") {
      const e = /--entrypoint(?:=|\s+)(?<raw>"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+)/.exec(text)?.groups?.raw;
      let v: string | null = null;
      if (e) {
        if (e.startsWith('"') && e.endsWith('"')) v = e.slice(1, -1).replace(/\\(["$`\\])/g, "$1");
        else if (e.startsWith("'") && e.endsWith("'")) v = e.slice(1, -1);
        else v = e;
      }
      if (v && v.trim()) values.set(option, [...new Set([...((values.get(option) as string[] | undefined) ?? []), v])]);
      continue;
    }
    const value = m[2];
    if (value !== undefined && value !== "") {
      const cur = values.get(option);
      values.set(option, [...new Set([...(Array.isArray(cur) ? cur : []), value])]);
    } else values.set(option, true);
  }
  const out: string[] = [];
  for (const [option, v] of values) {
    // a flag Coolify maps with no value: `true` in the compose file
    if (v === true) {
      if (option === "--init" || option === "--privileged") out.push(option);
      continue;
    }
    if (option === "--ulimit") {
      // `nofile=1024:2048` -> soft 1024 hard 2048; `nofile=1024` -> soft only (docker takes the same value as hard)
      for (const u of v) {
        const [type, limits] = u.split("=");
        if (!type || limits === undefined) continue;
        out.push(`--ulimit ${shellWord(`${type}=${limits}`)}`);
      }
      continue;
    }
    // one value only (Coolify takes the first)
    if (option === "--shm-size" || option === "--hostname" || option === "--entrypoint") {
      // compose splits an entrypoint of several words into the command; `docker run --entrypoint` takes one executable only
      if (option === "--entrypoint" && /\s/.test(v[0] ?? "")) unsupported.add(option);
      else if (v[0]?.trim()) out.push(`${option} ${shellWord(v[0])}`);
      continue;
    }
    if (option === "--gpus") {
      out.push(`--gpus ${shellWord(v[0])}`);
      continue;
    }
    if (option === "--init" || option === "--privileged") {
      out.push(option);
      continue;
    }
    for (const x of v) out.push(`${option} ${shellWord(x)}`);
  }
  return { flags: out.join(" "), ignored: [...ignored].sort(), unsupported: [...unsupported] };
}

/**
 * Take `--gpus` out of a flag string built above. A list of several devices cannot stay a raw flag (Docker reads its commas as separate
 * fields), so the caller sets it as the app's GPU setting. `several` = that list, when the flag holds one.
 */
export function withoutGpusFlag(flags: string): { flags: string; several?: string } {
  const several = /(?:^| )--gpus (device=[A-Za-z0-9_.:-]+(?:,[A-Za-z0-9_.:-]+)+)(?= |$)/.exec(flags)?.[1];
  return { flags: flags.replace(/(^| )--gpus [^ ]+/g, "").trim(), ...(several ? { several } : {}) };
}
