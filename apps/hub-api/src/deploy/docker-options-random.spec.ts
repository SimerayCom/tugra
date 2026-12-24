import { execFileSync } from "node:child_process";
import { dockerOptionsArgs, tokenizeDockerOptions } from "./deploy-script";
import { assertSafeDockerOptions, dockerOptionBinds } from "./docker-options-safety";
import { canonicalOptionValue, parseMountOpt, parseNetworkOpt } from "./docker-run-names";

/** A small fixed-seed generator: the same inputs on every run, so a failure can be repeated. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const next = rng(20261224);
const pick = <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)];
const some = (from: readonly string[], max: number, by = ""): string => Array.from({ length: 1 + Math.floor(next() * max) }, () => pick(from)).join(by);

const NOISE = ['"', "'", "\\", "\n", "\r", "\t", " ", ",", "=", ":", "-", "--", "/", "..", ".", "\u00a0", "\u200b", "\u0085", "\ufeff", "\u202e", "İ", "é", "\u0000", "$(x)", "`x`", ";", "a"];
const FIELDS = ["type=bind", "type=volume", "type=image", "TYPE=Bind", "src=/", "source=/etc", "src=/mnt/a", "src=data", '"src=/"', '"src=/mnt/a,b"', "dst=/x", "readonly", "ro=false", "readonly=true", "volume-opt=o=bind", "volume-opt=device=/", "name=tugra_default", "name=web", "alias=api", "alias=postgres", "Alias=hub-api"];
const FLAGS = ["--mount", "--network", "--net", "-v", "--volume", "-e", "--env", "--label", "-l", "--cap-add", "--memory", "-itv", "--privileged", "--pid", "--use-api-socket", "--init", "--security-opt"];
const VALUES = ["/:/h", "/mnt/a:/a", "/mnt/a:/a:ro", "data:/d", "tugra_x:/d", "A=b", "A", "host", "web", "NET_ADMIN", "512m", "/var/run/docker.sock:/s", "traefik.enable=true", "seccomp=unconfined"];

/** Options that are mostly well formed, with a character of noise put in at random places. */
function options(): string {
  const words = Array.from({ length: 1 + Math.floor(next() * 3) }, () => {
    const flag = pick(FLAGS);
    const value = next() < 0.5 ? some(FIELDS, 4, ",") : pick(VALUES);
    const quoted = pick([value, `'${value}'`, `"${value.replace(/"/g, '\\"')}"`]);
    return next() < 0.5 ? `${flag}=${quoted}` : `${flag} ${quoted}`;
  });
  let text = words.join(" ");
  for (let n = Math.floor(next() * 3); n > 0; n--) {
    const at = Math.floor(next() * (text.length + 1));
    text = text.slice(0, at) + pick(NOISE) + text.slice(next() < 0.5 ? at : at + 1);
  }
  return text;
}

/** The words a shell hands docker for the text Tugra writes (all of them in one shell: one per input would take minutes). */
function shellWords(lines: string[]): string[][] {
  const script = lines.map((l) => `for w in ${l}; do printf '%s\\0' "$w"; done; printf '\\1\\0'`).join("\n");
  const out = execFileSync("bash", ["-s"], { input: script, maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
  const all: string[][] = [[]];
  for (const w of out.split("\0").slice(0, -1)) {
    if (w === "\u0001") all.push([]);
    else all[all.length - 1].push(w);
  }
  return all.slice(0, -1);
}

describe("Docker options, random and broken input", () => {
  const texts = Array.from({ length: 20_000 }, options);
  const accepted = texts.filter((t) => {
    try {
      assertSafeDockerOptions(t, { appId: "app1" });
      return true;
    } catch {
      return false;
    }
  });

  it("the generator reaches both answers often enough to mean something", () => {
    expect(accepted.length).toBeGreaterThan(500);
    expect(texts.length - accepted.length).toBeGreaterThan(5_000);
  });

  it("what passed the check, passes it again in the form that reaches Docker, with the same folders", () => {
    const sent = shellWords(accepted.map((t) => dockerOptionsArgs(t)));
    expect(sent).toHaveLength(accepted.length);
    const requote = (words: string[]) => words.map((w) => `'${w.replace(/'/g, `'\\''`)}'`).join(" ");
    accepted.forEach((t, i) => {
      const words = sent[i];
      expect(words).toHaveLength(tokenizeDockerOptions(t).length);
      expect(() => assertSafeDockerOptions(requote(words), { appId: "app1" })).not.toThrow();
      expect(dockerOptionBinds(requote(words))).toEqual(dockerOptionBinds(t));
    });
  });

  it("nothing that hands over the server is among them", () => {
    const sent = shellWords(accepted.map((t) => dockerOptionsArgs(t)));
    let folders = 0;
    for (const words of sent) {
      // eslint-disable-next-line no-control-regex
      expect(words.join(" ")).not.toMatch(/[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f]|\p{Cf}/u);
      words.forEach((w, i) => {
        expect(w).not.toMatch(/^--(?:privileged|use-api-socket)/);
        // the value of a flag that reaches the server's files or networks, glued to it or the word after it; any other value is only text
        const at = /^(?:(--mount|--volume|--network|--net)=|(-[it]*v)=?)([^]+)$/.exec(w);
        const flag = at ? (at[1] ?? "-v") : (/^(?:--mount|--volume|--network|--net|-[it]*v)$/.exec(words[i - 1] ?? "")?.[0].replace(/^-[it]*v$/, "-v") ?? null);
        if (!flag) return;
        const value = at ? at[3] : w;
        if (flag === "--mount") {
          expect(value).not.toMatch(/volume-opt|[\r\n]/i);
          if (!/type=image(?!.*type=)/i.test(value)) expect(value).not.toMatch(/(?:src|source)=(?:\/(?:,|"|$|etc)|tugra)/i);
          folders++;
        } else if (flag === "-v" || flag === "--volume") {
          expect(value).not.toMatch(/^(?:\/+:|\/etc|tugra|\.|.*docker\.sock)/);
          folders++;
        } else expect(value).not.toMatch(/tugra_default|postgres|hub-api|^host$/i);
      });
    }
    expect(folders).toBeGreaterThan(200);
  });
});

describe("a --mount and --network value is written again from the fields that were judged", () => {
  it.each([
    ["--mount", '"type=bind","src=/mnt/a",dst=/x', "type=bind,src=/mnt/a,dst=/x"],
    ["--mount", 'type=bind,"src=/mnt/a,b",dst=/x', 'type=bind,"src=/mnt/a,b",dst=/x'],
    ["--mount", 'type=bind,"src=/mnt/a""b",dst=/x', 'type=bind,"src=/mnt/a""b",dst=/x'],
    ["--network", '"name=web","alias=api"', "name=web,alias=api"],
    ["--net", "web", "web"],
    ["--label", '"a,b"', '"a,b"'],
  ])("%s %s", (flag, value, want) => {
    expect(canonicalOptionValue(flag, value)).toBe(want);
    if (flag === "--mount") expect(parseMountOpt(want)).toEqual(parseMountOpt(value));
    if (flag === "--network") expect(parseNetworkOpt(want)).toEqual(parseNetworkOpt(value));
  });
  it("in both spellings on the command line; what cannot be read is left for Docker to refuse", () => {
    expect(dockerOptionsArgs(`--mount '"type=bind",src=/mnt/a,dst=/x' --mount='"type=bind",src=/mnt/a,dst=/x' --init`)).toBe("'--mount' 'type=bind,src=/mnt/a,dst=/x' '--mount=type=bind,src=/mnt/a,dst=/x' '--init'");
    expect(dockerOptionsArgs(`--mount 'type=bind,"src'`)).toBe(`'--mount' 'type=bind,"src'`);
  });
});

describe("only flags Tugra knows, and only variables with a value", () => {
  it.each(["--some-new-flag x", "--some-new-flag=x", "--gateway-socket=1"])("%s is refused unless the owner allowed host-level options", (o) => {
    expect(() => assertSafeDockerOptions(o)).toThrow(/not a flag Tugra knows/);
    expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).not.toThrow();
  });
  it.each(["-e TUGRA_TOKEN", "-eTUGRA_TOKEN", "-ite TUGRA_TOKEN", "--env TUGRA_TOKEN", "--env=TUGRA_TOKEN", "-e=TUGRA_TOKEN", "-e A=b -e PATH", "-e TUGRA_TOKEN,PATH", "-e 'TUGRA_TOKEN '", "-e -e TUGRA_TOKEN", "-e =TUGRA_TOKEN"])("%s would copy the agent's own variable into the app", (o) => {
    expect(() => assertSafeDockerOptions(o)).toThrow(/needs a value .*define it in the environment variables of the app/);
    expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).toThrow(/needs a value/);
  });
  it.each(["-e A=b", "--env A=", "--env=A=b=c", "-eA=b"])("%s stays fine", (o) => expect(() => assertSafeDockerOptions(o)).not.toThrow());
  it("every flag of docker run that is not held back stays usable", () => {
    const flags = "--add-host=a:1.2.3.4 --attach=stdout --blkio-weight=10 --cap-drop=ALL --cpus=1 --cpu-shares=5 --cpuset-cpus=0 --detach-keys=x --dns=1.1.1.1 --dns-option=x --dns-opt=x --dns-search=x --domainname=x --entrypoint=x --expose=80 --gpus=all --group-add=1 --health-cmd=x --health-start-interval=1s --hostname=x --init --interactive --tty --ip=1.2.3.4 --isolation=default --kernel-memory=1 --log-driver=local --log-opt=max-size=5m --mac-address=x --memory=1g --memory-swap=1g --no-healthcheck --oom-kill-disable --oom-score-adj=1 --pids-limit=5 --platform=linux/amd64 --publish=80:80 --pull=never --quiet --read-only --restart=no --runtime=runc --shm-size=1g --sig-proxy=false --stop-signal=INT --stop-timeout=5 --storage-opt=size=1 --sysctl=a=b --tmpfs=/t --ulimit=a=1 --user=1 --workdir=/w";
    expect(() => assertSafeDockerOptions(flags)).not.toThrow();
  });
});
