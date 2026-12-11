import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const LIB = resolve(__dirname, "../../../../scripts/lib/refreshhelper.sh");

/** A container is a file `project|image|volume|running`; `docker` is a shell function over those files. */
const STUB = `
docker() {
  case "$1" in
    inspect) [ -f "$S/$4" ] || return 1; IFS='|' read -r p i v r < "$S/$4"
      case "$3" in *State.Running*) echo "$p $r" ;; *Config.Image*) echo "$p|$i|$v" ;; *) echo "$p" ;; esac ;;
    rename) mv "$S/$2" "$S/$3" ;;
    rm) rm -f "$S/$3" ;;
    start) echo "$2" >> "$S/started" ;;
  esac
}
`;

const IMAGE = "ghcr.io/simeraycom/tugra-agent:0.1.0-beta.93@sha256:abc";
const VOLUME = "tugra_tugra-agent-data";

describe("refreshhelper.sh: an agent that compose no longer knows (it updated itself)", () => {
  const box = (containers: Record<string, string>, body: string) => {
    const S = mkdtempSync(join(tmpdir(), "adopt-"));
    for (const [name, facts] of Object.entries(containers)) writeFileSync(join(S, name), `${facts}\n`);
    const r = spawnSync("bash", ["-c", `source ${LIB}\n${STUB}\n${body}`], { env: { PATH: process.env.PATH, S }, encoding: "utf8" });
    const read = (n: string) => (existsSync(join(S, n)) ? readFileSync(join(S, n), "utf8").trim() : null);
    return { out: r.stdout.trim(), read };
  };
  const unlabelled = { "tugra-agent-1": `|${IMAGE}|${VOLUME}|true` };

  it("renames it out of the way while it keeps running", () => {
    const r = box(unlabelled, "_refreshhelper_set_aside_agent tugra");
    expect(r.out).toBe("tugra-agent-1-unmanaged");
    expect(r.read("tugra-agent-1")).toBeNull();
    expect(r.read("tugra-agent-1-unmanaged")).toContain("|true");
  });

  it.each([
    ["compose already knows it", `tugra|${IMAGE}|${VOLUME}|true`],
    ["it is another image", `|ghcr.io/someone/other:1|${VOLUME}|true`],
    ["it has another identity volume", `|${IMAGE}|elsewhere|true`],
  ])("leaves the container alone when %s", (_n, facts) => {
    const r = box({ "tugra-agent-1": facts }, "_refreshhelper_set_aside_agent tugra");
    expect(r.out).toBe("");
    expect(r.read("tugra-agent-1")).toBe(facts);
  });

  it("removes the old one once the compose agent runs", () => {
    const r = box(unlabelled, `old=$(_refreshhelper_set_aside_agent tugra); echo 'tugra|${IMAGE}|${VOLUME}|true' > "$S/tugra-agent-1"; _refreshhelper_settle_agent tugra "$old"`);
    expect(r.out).toBe("TUGRA_HELPER agent=adopted");
    expect(r.read("tugra-agent-1-unmanaged")).toBeNull();
    expect(r.read("tugra-agent-1")).toContain("tugra|");
  });

  it.each([
    ["compose created nothing", ""],
    ["the compose agent does not run", `echo 'tugra|${IMAGE}|${VOLUME}|false' > "$S/tugra-agent-1";`],
  ])("puts the old one back when %s", (_n, after) => {
    const r = box(unlabelled, `old=$(_refreshhelper_set_aside_agent tugra); ${after} _refreshhelper_settle_agent tugra "$old"`);
    expect(r.out).toBe("TUGRA_HELPER agent=restored");
    expect(r.read("tugra-agent-1")).toBe(unlabelled["tugra-agent-1"]);
    expect(r.read("started")).toBe("tugra-agent-1");
  });
});
