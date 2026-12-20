import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAppReadyScript,
  parseAppReady,
  FALLBACK_CERT_DIR,
  buildAdoptImageScript,
  buildContainerDetailScript,
  buildFallbackInstallScript,
  buildFallbackRemoveScript,
  buildInPlaceProbeScript,
  buildNewCertCheckScript,
  buildRestartPolicyScript,
  buildVolumeAliasScript,
  isNewLetsEncryptCert,
  parseAdopt,
  parseAlias,
  parseContainerDetail,
  parseFallbackInstall,
  parseInPlaceProbe,
  parseNewCertCheck,
  parsePolicy,
  buildDbFingerprintScript,
  checkLevelOf,
  parseDbFingerprint,
  dbBeforeReason,
  dbVerifyReason,
  sameDatabase,
  type DbFingerprint,
} from "./inplace-scripts";
import { PROXY_DYNAMIC_DIR } from "../deploy/panel-router";

const ID = "a".repeat(64);
const ID2 = "b".repeat(64);
const ctr = { id: ID, name: "abc-20261125T101010", image: "abc:1234" };
const HAS_OPENSSL = spawnSync("openssl", ["version"]).status === 0;

const ALL = (): string[] => [
  buildContainerDetailScript([ctr]),
  buildAdoptImageScript({ image: "abc:1234", tag: "tugra_app1:dep1" }),
  buildVolumeAliasScript([{ from: "abc-data", to: "tugra_appv_app1_data" }]),
  buildRestartPolicyScript([{ ...ctr, policy: "unless-stopped" }]),
  buildInPlaceProbeScript({ via: "tugra-dark", hosts: ["a.example.com"], path: "/", twice: true }),
  buildInPlaceProbeScript({ via: "coolify", hosts: ["a.example.com"], path: "/" }),
  buildFallbackInstallScript({ hosts: ["a.example.com"] }),
  buildFallbackRemoveScript(["a.example.com"]),
  buildNewCertCheckScript("a.example.com"),
];

describe("source safety of every script", () => {
  it("never removes, kills, prunes or deletes anything of Coolify's, and never asks for an environment", () => {
    for (const s of ALL()) {
      expect(s).not.toMatch(/docker\s+(rm|kill|prune|rmi|system|container\s+rm)\b/);
      expect(s).not.toMatch(/docker\s+volume\s+(rm|prune)/);
      expect(s).not.toMatch(/docker\s+image\s+(rm|prune)/);
      expect(s).not.toMatch(/\.Config\.Env|\.Env\b|docker\s+exec|--env|printenv/);
      expect(s).not.toMatch(/rm\s+-[a-z]*r/); // no recursive delete
    }
  });
  it("the removal script only names the files this lane wrote", () => {
    const s = buildFallbackRemoveScript(["a.example.com"]);
    expect(s).toContain(`${PROXY_DYNAMIC_DIR}/tls-fb-a-example-com.yml`);
    expect(s).toContain(`${FALLBACK_CERT_DIR}/fb-a-example-com.crt`);
    expect(s).not.toMatch(/\*/);
  });
});

describe("validation: nothing hostile reaches a shell", () => {
  it("refuses a bad recorded container, image, tag, volume, host, path and acme path", () => {
    expect(() => buildContainerDetailScript([{ ...ctr, id: "short" }])).toThrow();
    expect(() => buildContainerDetailScript([{ ...ctr, name: "x; rm -rf /" }])).toThrow();
    expect(() => buildAdoptImageScript({ image: "a b", tag: "tugra_x:y" })).toThrow();
    expect(() => buildAdoptImageScript({ image: "abc:1", tag: "Evil:$(id)" })).toThrow();
    expect(() => buildVolumeAliasScript([{ from: "a;b", to: "ok" }])).toThrow();
    expect(() => buildVolumeAliasScript([{ from: "ok", to: "$(id)" }])).toThrow();
    expect(() => buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com; id"], path: "/" })).toThrow();
    expect(() => buildInPlaceProbeScript({ via: "local", hosts: [], path: "/" })).toThrow();
    expect(() => buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com"], path: "no-slash" })).toThrow();
    expect(() => buildFallbackInstallScript({ hosts: ["a.example.com"], acmePath: "/data/../etc/shadow" })).toThrow();
    expect(() => buildFallbackInstallScript({ hosts: ["a.example.com"], acmePath: "relative" })).toThrow();
    expect(() => buildFallbackRemoveScript(["bad host"])).toThrow();
    expect(() => buildNewCertCheckScript("x$(id)")).toThrow();
    expect(() => buildRestartPolicyScript([{ ...ctr, policy: "bogus" as never }])).toThrow();
  });
});

describe("parsers fail closed", () => {
  it("the detail parser needs its END marker and ignores ids it did not ask for", () => {
    expect(parseContainerDetail(`TUGRA_IP_RESTART|${ID}|always\n`, [ID])).toBeNull();
    const out = [
      `TUGRA_IP_RESTART|${ID}|unless-stopped`,
      `TUGRA_IP_IMAGE|${ID}|sha256:${"c".repeat(64)}`,
      `TUGRA_IP_MOUNT|${ID}|volume|abc-data|/var/lib/docker/volumes/abc-data/_data|/data|true`,
      `TUGRA_IP_MOUNT|${ID}|bind||/srv/media|/media|false`,
      `TUGRA_IP_MOUNT|${ID2}|volume|other|/x|/y|true`,
      `TUGRA_IP_RESTART|${ID2}|always`,
      "TUGRA_IP_DETAIL_END",
    ].join("\n");
    const m = parseContainerDetail(out, [ID])!;
    expect(m.size).toBe(1);
    expect(m.get(ID)).toEqual({
      id: ID,
      restart: "unless-stopped",
      imageId: `sha256:${"c".repeat(64)}`,
      mounts: [
        { type: "volume", source: "abc-data", destination: "/data", rw: true },
        { type: "bind", source: "/srv/media", destination: "/media", rw: false },
      ],
    });
  });
  it("an empty restart policy is `no`; a container with no image line is absent", () => {
    const out = [`TUGRA_IP_RESTART|${ID}|`, `TUGRA_IP_IMAGE|${ID}|sha256:${"c".repeat(64)}`, `TUGRA_IP_RESTART|${ID2}|always`, "TUGRA_IP_DETAIL_END"].join("\n");
    const m = parseContainerDetail(out, [ID, ID2])!;
    expect(m.get(ID)!.restart).toBe("no");
    expect(m.has(ID2)).toBe(false);
  });
  it("a truncated output is null everywhere", () => {
    const cut = "…(truncated)";
    expect(parseContainerDetail(`TUGRA_IP_DETAIL_END${cut}`, [ID])).toBeNull();
    expect(parseAdopt(`TUGRA_IP_ADOPT|ok${cut}`)).toBeNull();
    expect(parseAlias(`${cut}`, ["x"])).toBeNull();
    expect(parseInPlaceProbe(`TUGRA_IP_PROBE_END${cut}`, ["a.example.com"])).toBeNull();
    expect(parseFallbackInstall(cut, ["a.example.com"])).toBeNull();
    expect(parseNewCertCheck(cut, "a.example.com")).toBeNull();
  });
  it("adopt, alias, policy", () => {
    expect(parseAdopt("TUGRA_IP_ADOPT|ok")).toBe("ok");
    expect(parseAdopt("TUGRA_IP_ADOPT|missing")).toBe("missing");
    expect(parseAdopt("nothing")).toBeNull();
    expect(parseAlias("TUGRA_IP_ALIAS|v|created", ["v"])!.get("v")).toBe("created");
    expect(parseAlias("TUGRA_IP_ALIAS|v|created", ["v", "w"])).toBeNull(); // a missing answer is not a pass
    expect(parseAlias("TUGRA_IP_ALIAS|other|created", ["v"])).toBeNull();
    expect(parsePolicy(`TUGRA_IP_POLICY|${ID}|ok\nTUGRA_IP_POLICY|${ID2}|mismatch\nTUGRA_IP_POLICY|${"c".repeat(64)}|ok`, [ID, ID2]).size).toBe(2);
  });
  it("the probe parser: markers, status 000, a bad hash, a host nobody asked for", () => {
    const h = "d".repeat(64);
    const r = parseInPlaceProbe(["TUGRA_IP_PROBE|a.example.com|200|" + h + "|" + h, "TUGRA_IP_PROBE|b.example.com|000|none|none", "TUGRA_IP_PROBE|evil.example.com|200|" + h + "|" + h, "TUGRA_IP_PROBE_END"].join("\n"), ["a.example.com", "b.example.com"]);
    expect(r).toEqual({ kind: "ok", hosts: { "a.example.com": { status: 200, hash: h, hash2: h, size: null, location: null }, "b.example.com": { status: null, hash: null, hash2: null, size: null, location: null } } });
    expect(parseInPlaceProbe("TUGRA_IP_PROBE|NOPROXY\nTUGRA_IP_PROBE_END", ["a.example.com"])).toEqual({ kind: "noproxy" });
    expect(parseInPlaceProbe("TUGRA_IP_PROBE|NOCURL\nTUGRA_IP_PROBE_END", ["a.example.com"])).toEqual({ kind: "nocurl" });
    expect(parseInPlaceProbe("TUGRA_IP_PROBE|a.example.com|200|" + h + "|" + h, ["a.example.com"])).toBeNull(); // no END
  });
  it("a body can never forge a marker: only the shell prints them and the parser ignores non-marker lines", () => {
    expect(parseInPlaceProbe("hello\nTUGRA_IP_PROBE|a.example.com|200|zz|zz\nTUGRA_IP_PROBE_END", ["a.example.com"])).toEqual({ kind: "ok", hosts: { "a.example.com": { status: 200, hash: null, hash2: null, size: null, location: null } } });
  });
  it("the served-certificate parser and the new-certificate rule", () => {
    const served = parseNewCertCheck("TUGRA_IP_CERT|a.example.com|served|0ABC|C=US, O=Let's Encrypt, CN=R11", "a.example.com")!;
    expect(served).toEqual({ state: "served", serial: "0ABC", issuer: "C=US, O=Let's Encrypt, CN=R11" });
    expect(isNewLetsEncryptCert(served, "0DEF")).toBe(true);
    expect(isNewLetsEncryptCert(served, "0abc")).toBe(false); // the fallback itself
    expect(isNewLetsEncryptCert({ ...served, issuer: "CN=TRAEFIK DEFAULT CERT" } as never, "0DEF")).toBe(false);
    expect(isNewLetsEncryptCert({ state: "none" }, null)).toBe(false);
    expect(parseNewCertCheck("TUGRA_IP_CERT|a.example.com|noopenssl|-|-", "a.example.com")).toEqual({ state: "noopenssl" });
    expect(parseNewCertCheck("TUGRA_IP_CERT|other.example.com|served|01|x", "a.example.com")).toBeNull();
  });
  it("taking a fallback away also nudges the proxy (an empty dynamic file written and removed), so a host whose earlier order failed is asked for again", () => {
    const script = buildFallbackRemoveScript(["a.example.com"]);
    expect(script).toContain("tugra-acme-retry.yml");
    expect(script).toMatch(/printf 'http: \{\}\\n' > "\$N"/);
    expect(script).toMatch(/rm -f "\$N"/);
    expect(script.indexOf("tugra-acme-retry.yml")).toBeLessThan(script.indexOf("TUGRA_IP_FALLBACK_REMOVED"));
  });
  it("recognises the issuer as the check script really prints it (spaces around '=', apostrophe filtered to a space, YR/YE intermediates)", () => {
    const as = (issuer: string) => ({ state: "served" as const, serial: "0ABC", issuer });
    for (const issuer of ["C = US, O = Let s Encrypt, CN = YR1", "C = US, O = Let s Encrypt, CN = YR2", "C = US, O = Let s Encrypt, CN = E7", "C=US, O=Let's Encrypt, CN=R11", "C = US, O = ISRG, CN = YE1"]) {
      expect(isNewLetsEncryptCert(as(issuer), null)).toBe(true);
    }
    for (const issuer of ["CN = TRAEFIK DEFAULT CERT", "C = US, O = Google Trust Services, CN = WE1", "C = US, O = DigiCert Inc, CN = RapidSSL TLS RSA CA G1"]) {
      expect(isNewLetsEncryptCert(as(issuer), null)).toBe(false);
    }
  });
});

// ───────────────────────────── real execution on fixtures ─────────────────────────────

let dir: string;
let bin: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "inplace-"));
  bin = join(dir, "bin");
  mkdirSync(bin);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const writeBin = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
const run = (script: string, env: Record<string, string> = {}) => spawnSync("/bin/sh", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, ...env }, encoding: "utf8" });

describe("the exact image of a container (digests and version label), executed against a fake docker", () => {
  const DG = `sha256:${"d".repeat(64)}`;
  const fakeDocker = `
case "$1" in
  inspect)
    case "$3" in
      *RestartPolicy*) echo "always";;
      *.Name*) echo "/${ctr.name}|${ctr.image}";;
      *Image*) echo "sha256:${"c".repeat(64)}";;
      *) ;;
    esac;;
  image)
    case "$4" in
      *RepoDigests*) [ -n "\${DIGESTS:-}" ] && printf '%s\\n' $DIGESTS;;
      *Labels*) printf '%s\\n' "\${VERSION:-}";;
    esac;;
esac
exit 0
`;
  it("reads the registry digests and the version label of the image the container runs, and parses them", () => {
    writeBin("docker", fakeDocker);
    const r = run(buildContainerDetailScript([ctr]), { DIGESTS: `abc@${DG} mirror/abc@${DG}`, VERSION: "1.11.3" });
    expect(r.stdout).toContain(`TUGRA_IP_RDIG|${ID}|abc@${DG}`);
    expect(r.stdout).toContain(`TUGRA_IP_IMGVER|${ID}|1.11.3`);
    const d = parseContainerDetail(r.stdout, [ID])!.get(ID)!;
    expect(d.repoDigests).toEqual([`abc@${DG}`, `mirror/abc@${DG}`]);
    expect(d.imageVersion).toBe("1.11.3");
  });
  it("a host that reports no digest and no label gives a detail with neither (unknown, never a failure)", () => {
    writeBin("docker", fakeDocker);
    const d = parseContainerDetail(run(buildContainerDetailScript([ctr])).stdout, [ID])!.get(ID)!;
    expect(d.restart).toBe("always");
    expect(d.repoDigests).toBeUndefined();
    expect(d.imageVersion).toBeUndefined();
  });
  it("a version label that is not a plain token is never printed; a digest line of another shape is dropped", () => {
    writeBin("docker", fakeDocker);
    const r = run(buildContainerDetailScript([ctr]), { VERSION: "1.0 (beta)" });
    expect(r.stdout).not.toContain("IMGVER");
    const out = [`TUGRA_IP_RESTART|${ID}|always`, `TUGRA_IP_IMAGE|${ID}|sha256:${"c".repeat(64)}`, `TUGRA_IP_RDIG|${ID}|abc@sha256:short`, `TUGRA_IP_RDIG|${ID2}|abc@${DG}`, `TUGRA_IP_IMGVER|${ID}|bad value`, "TUGRA_IP_DETAIL_END"].join("\n");
    const d = parseContainerDetail(out, [ID])!.get(ID)!;
    expect(d.repoDigests).toBeUndefined();
    expect(d.imageVersion).toBeUndefined();
  });
});

describe("container detail: a TCP or UDP router label", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const base = (id: string) => [`TUGRA_IP_RESTART|${id}|unless-stopped`, `TUGRA_IP_IMAGE|${id}|sha256:${"c".repeat(64)}`];
  it("marks only the container that carries one, and only a well-formed line for a container that was asked for counts", () => {
    const out = [...base(A), `TUGRA_IP_NONHTTP|${A}`, ...base(B), `TUGRA_IP_NONHTTP|${"d".repeat(64)}`, `TUGRA_IP_NONHTTP|${B}|x`, "TUGRA_IP_DETAIL_END"].join("\n");
    const m = parseContainerDetail(out, [A, B])!;
    expect(m.get(A)!.nonHttpRoute).toBe(true);
    expect(m.get(B)!.nonHttpRoute).toBeUndefined();
  });
  it("the detail script asks docker for the label prefixes, never for a label's value", () => {
    const sc = buildContainerDetailScript([{ id: A, name: "web", image: "web:1" }]);
    expect(sc).toContain('(eq (slice $k 0 20) "traefik.tcp.routers.") (eq (slice $k 0 20) "traefik.udp.routers.")');
    expect(sc).toMatch(/TUGRA_IP_NONHTTP\|\{\{\$\.Id\}\}\{\{"\\n"\}\}/);
  });
});

describe("probe, executed against a fake curl", () => {
  const fakeCurl = `
out=""; res=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2;; --resolve) res="$2"; shift 2;; -w|-m) shift 2;; -*) shift;; *) url="$1"; shift;; esac
done
echo "$res $url" >> "$FAKE_LOG"
n=$(cat "$FAKE_DIR/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_DIR/count"
if [ -n "\${DYN:-}" ]; then echo "page $n" > "$out"; else echo "same page" > "$out"; fi
printf '%s %s %s' "\${CODE:-200}" "\${SIZE:-10}" "\${LOC:-}"
`;
  // the box's docker, as on a box where Tugra's proxy runs and holds :443; OWNER / RUNNING / FLIP change what it says
  const fakeDocker = `
case "$1 $2" in
  "container inspect") echo "\${RUNNING:-true}"; exit 0;;
  "port tugra-proxy")
    n=$(cat "$FAKE_DIR/ports" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_DIR/ports"
    # FLIP: the first look sees Tugra's proxy on :443, every later one does not (the port changed hands during the fetches)
    if [ -n "\${FLIP:-}" ] && [ "$n" -gt 1 ]; then exit 1; fi
    if [ -n "\${OWNER:-}" ]; then printf '%s\\n' "$OWNER"; else printf '0.0.0.0:443\\n[::]:443\\n'; fi
    exit 0;;
esac
exit 1
`;
  beforeEach(() => writeBin("docker", fakeDocker));
  it("prints status and the sha256 of the body, never the body, and goes to the chosen address", () => {
    writeBin("curl", fakeCurl);
    const s = buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com", "b.example.com"], path: "/health" });
    const r = run(s, { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir });
    const want = createHash("sha256").update("same page\n").digest("hex");
    expect(parseInPlaceProbe(r.stdout, ["a.example.com", "b.example.com"])).toEqual({
      kind: "ok",
      hosts: { "a.example.com": { status: 200, status2: 200, hash: want, hash2: want, size: 10, location: null }, "b.example.com": { status: 200, status2: 200, hash: want, hash2: want, size: 10, location: null } },
    });
    expect(r.stdout).not.toContain("same page");
    const log = readFileSync(join(dir, "log"), "utf8");
    expect(log).toContain("a.example.com:443:127.0.0.1 https://a.example.com/health");
  });
  it("a domain routed at a path is probed at that path, the others at the given one", () => {
    writeBin("curl", fakeCurl);
    const s = buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com", "b.example.com"], path: "/", paths: { "a.example.com": "/api" } });
    const r = run(s, { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir });
    expect(parseInPlaceProbe(r.stdout, ["a.example.com", "b.example.com"])).toMatchObject({ kind: "ok" });
    const log = readFileSync(join(dir, "log"), "utf8");
    expect(log).toContain("https://a.example.com/api");
    expect(log).toContain("https://b.example.com/\n");
    expect(() => buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com"], path: "/", paths: { "a.example.com": "api; id" } })).toThrow();
  });
  it("two fetches tell a page that changes every time from one that does not", () => {
    writeBin("curl", fakeCurl);
    const s = buildInPlaceProbeScript({ via: "coolify", hosts: ["a.example.com"], path: "/", twice: true });
    const r = run(s, { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir, DYN: "1" });
    const p = parseInPlaceProbe(r.stdout, ["a.example.com"]) as { kind: "ok"; hosts: Record<string, { hash: string; hash2: string }> };
    expect(p.hosts["a.example.com"].hash).not.toBe(p.hosts["a.example.com"].hash2);
  });
  it("a look at the box's :443 counts only while Tugra's running proxy holds the port, checked before the first fetch and after the last", () => {
    writeBin("curl", fakeCurl);
    const s = buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com"], path: "/" });
    const env = { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir };
    // the proxy is stopped (Coolify's took the port back), or it holds 443 only on another address, or nothing holds it at all
    expect(parseInPlaceProbe(run(s, { ...env, RUNNING: "false" }).stdout, ["a.example.com"])).toEqual({ kind: "nottugra" });
    expect(parseInPlaceProbe(run(s, { ...env, OWNER: "10.0.0.5:443" }).stdout, ["a.example.com"])).toEqual({ kind: "nottugra" });
    expect(parseInPlaceProbe(run(s, { ...env, OWNER: "0.0.0.0:8443" }).stdout, ["a.example.com"])).toEqual({ kind: "nottugra" });
    // nothing was fetched while the port was not Tugra's
    expect(() => readFileSync(join(dir, "log"), "utf8")).toThrow();
    // the port changed hands while the hosts were read: the answers already printed do not count
    writeFileSync(join(dir, "ports"), "0");
    const flipped = run(s, { ...env, FLIP: "1" });
    expect(flipped.stdout).toContain("TUGRA_IP_PROBE|a.example.com|200|");
    expect(parseInPlaceProbe(flipped.stdout, ["a.example.com"])).toEqual({ kind: "nottugra" });
    // a look through Coolify's proxy (before the swap) or Tugra's dark address asks nothing of the port
    expect(buildInPlaceProbeScript({ via: "coolify", hosts: ["a.example.com"], path: "/" })).not.toContain("docker port");
    expect(buildInPlaceProbeScript({ via: "tugra-dark", hosts: ["a.example.com"], path: "/" })).not.toContain("docker port");
  });
  it("a failing curl is status 000, not a pass", () => {
    writeBin("curl", "exit 7");
    const r = run(buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com"], path: "/" }), { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir });
    expect(parseInPlaceProbe(r.stdout, ["a.example.com"])).toEqual({ kind: "ok", hosts: { "a.example.com": { status: null, status2: null, hash: expect.any(String), hash2: expect.any(String), size: 0, location: null } } });
  });
  it("carries the status of the second fetch, so a pair of one good fetch and one failed fetch is told from a pair of two good ones", () => {
    const H = "a".repeat(64);
    const G = "b".repeat(64);
    const out = [`TUGRA_IP_PROBE|a.example.com|200|${H}|${G}|10||502`, `TUGRA_IP_PROBE|b.example.com|200|${H}|${H}|10||200`, "TUGRA_IP_PROBE_END"].join("\n");
    expect(parseInPlaceProbe(out, ["a.example.com", "b.example.com"])).toMatchObject({ hosts: { "a.example.com": { status: 200, status2: 502 }, "b.example.com": { status: 200, status2: 200 } } });
    // a row of an older hub has no second status: nothing to disagree
    expect((parseInPlaceProbe(`TUGRA_IP_PROBE|a.example.com|200|${H}|${H}|10|\nTUGRA_IP_PROBE_END`, ["a.example.com"]) as { hosts: Record<string, object> }).hosts["a.example.com"]).not.toHaveProperty("status2");
  });
  it("reports the size and where a redirect goes, without its query string or fragment", () => {
    writeBin("curl", fakeCurl);
    const s = buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com"], path: "/" });
    const r = run(s, { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir, CODE: "301", SIZE: "0", LOC: "https://www.example.com/en?token=SECRET#frag" });
    expect(parseInPlaceProbe(r.stdout, ["a.example.com"])).toMatchObject({ kind: "ok", hosts: { "a.example.com": { status: 301, size: 0, location: "https://www.example.com/en" } } });
    expect(r.stdout).not.toContain("SECRET");
  });
  it("an older host's five-field line still parses (no size, no location)", () => {
    const h = "e".repeat(64);
    expect(parseInPlaceProbe(`TUGRA_IP_PROBE|a.example.com|200|${h}|${h}\nTUGRA_IP_PROBE_END`, ["a.example.com"])).toMatchObject({ hosts: { "a.example.com": { status: 200, size: null, location: null } } });
  });
  it("the app readiness script reads state, health and restarts of each named container and prints absent for a missing one", () => {
    writeBin("docker", `[ "$1" = container ] && [ "$5" = tugra_a ] && { echo "TUGRA_IP_APP|/tugra_a|running|healthy|2"; exit 0; }; exit 1`);
    const out = run(buildAppReadyScript(["tugra_a", "tugra_b"])).stdout;
    expect(parseAppReady(out)).toEqual([
      { name: "tugra_a", state: "running", health: "healthy", restarts: 2 },
      { name: "tugra_b", state: "absent", health: "none", restarts: 0 },
    ]);
    expect(parseAppReady("TUGRA_IP_APP|/x|running|healthy|0")).toBeNull(); // no END
    expect(() => buildAppReadyScript(["a; rm -rf /"])).toThrow();
  });
  it("no curl on the box is reported, not guessed", () => {
    const r = run(buildInPlaceProbeScript({ via: "local", hosts: ["a.example.com"], path: "/" }), { PATH: bin });
    expect(parseInPlaceProbe(r.stdout, ["a.example.com"])).toEqual({ kind: "nocurl" });
  });
  it("the dark probe reads Tugra's proxy bridge address and reports a missing proxy", () => {
    writeBin("curl", fakeCurl);
    writeBin("docker", 'echo "172.18.0.5 "');
    const ok = run(buildInPlaceProbeScript({ via: "tugra-dark", hosts: ["a.example.com"], path: "/" }), { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir });
    expect(parseInPlaceProbe(ok.stdout, ["a.example.com"])).toMatchObject({ kind: "ok" });
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("a.example.com:443:172.18.0.5");
    writeBin("docker", "exit 1");
    const none = run(buildInPlaceProbeScript({ via: "tugra-dark", hosts: ["a.example.com"], path: "/" }), { FAKE_LOG: join(dir, "log"), FAKE_DIR: dir });
    expect(parseInPlaceProbe(none.stdout, ["a.example.com"])).toEqual({ kind: "noproxy" });
  });
});

describe("adopt and alias, executed against a fake docker", () => {
  const fakeDocker = `
echo "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "image inspect") [ -f "$FAKE_DIR/image-ok" ] ;;
  "tag "*) [ -f "$FAKE_DIR/tag-fails" ] && exit 1 || exit 0 ;;
  "volume inspect")
    v=""; for a in "$@"; do v="$a"; done
    [ -f "$FAKE_DIR/vol-$v" ] || exit 1
    case "$*" in *Mountpoint*) echo "/var/lib/docker/volumes/$v/_data";; *device*) cat "$FAKE_DIR/vol-$v";; esac ;;
  "volume create") for a in "$@"; do v="$a"; done; echo "/var/lib/docker/volumes/abc-data/_data" > "$FAKE_DIR/vol-$v"; echo created ;;
esac
`;
  const env = () => ({ FAKE_LOG: join(dir, "log"), FAKE_DIR: dir });
  it("tags the image Coolify built and reports a missing image without tagging", () => {
    writeBin("docker", fakeDocker);
    const s = buildAdoptImageScript({ image: "abc:1234", tag: "tugra_app1:dep1" });
    expect(parseAdopt(run(s, env()).stdout)).toBe("missing");
    writeFileSync(join(dir, "image-ok"), "");
    expect(parseAdopt(run(s, env()).stdout)).toBe("ok");
    const calls = readFileSync(join(dir, "log"), "utf8");
    expect(calls).toContain("tag abc:1234 tugra_app1:dep1");
    expect(calls.match(/^tag /gm)!.length).toBe(1);
    writeFileSync(join(dir, "tag-fails"), "");
    expect(parseAdopt(run(s, env()).stdout)).toBe("failed");
  });
  it("aliases a volume with a bind to the other one's data, no copy, and leaves an existing alias alone", () => {
    writeBin("docker", fakeDocker);
    writeFileSync(join(dir, "vol-abc-data"), "");
    const s = buildVolumeAliasScript([{ from: "abc-data", to: "tugra_appv_app1_data" }]);
    expect(parseAlias(run(s, env()).stdout, ["tugra_appv_app1_data"])!.get("tugra_appv_app1_data")).toBe("created");
    const create = readFileSync(join(dir, "log"), "utf8").split("\n").find((l) => l.startsWith("volume create"))!;
    expect(create).toContain("--opt type=none");
    expect(create).toContain("--opt o=bind");
    expect(create).toContain("device=/var/lib/docker/volumes/abc-data/_data");
    expect(parseAlias(run(s, env()).stdout, ["tugra_appv_app1_data"])!.get("tugra_appv_app1_data")).toBe("present");
  });
  it("refuses to treat an unrelated existing Tugra volume as the alias, and a missing Coolify volume is reported", () => {
    writeBin("docker", fakeDocker);
    writeFileSync(join(dir, "vol-abc-data"), "");
    writeFileSync(join(dir, "vol-tugra_appv_app1_data"), "/somewhere/else\n");
    expect(parseAlias(run(buildVolumeAliasScript([{ from: "abc-data", to: "tugra_appv_app1_data" }]), env()).stdout, ["tugra_appv_app1_data"])!.get("tugra_appv_app1_data")).toBe("foreign");
    expect(parseAlias(run(buildVolumeAliasScript([{ from: "gone-vol", to: "tugra_appv_app2_data" }]), env()).stdout, ["tugra_appv_app2_data"])!.get("tugra_appv_app2_data")).toBe("nosource");
  });
});

describe("restart policy, executed against a fake docker", () => {
  it("changes only a container whose id, name and image still match", () => {
    writeBin(
      "docker",
      `echo "$*" >> "$FAKE_LOG"
case "$1" in
  inspect) case "$*" in *"$FAKE_ID"*) echo "$FAKE_IDENT" ;; *) exit 1;; esac ;;
  update) exit 0 ;;
esac`,
    );
    const env = { FAKE_LOG: join(dir, "log"), FAKE_ID: ID, FAKE_IDENT: "/abc-20261125T101010|abc:1234" };
    const r = run(buildRestartPolicyScript([{ ...ctr, policy: "no" }, { id: ID2, name: "x-1", image: "x:1", policy: "no" }]), env);
    const p = parsePolicy(r.stdout, [ID, ID2]);
    expect(p.get(ID)).toBe("ok");
    expect(p.get(ID2)).toBe("gone");
    const r2 = run(buildRestartPolicyScript([{ ...ctr, policy: "no" }]), { ...env, FAKE_IDENT: "/abc-20261125T101010|evil:latest" });
    expect(parsePolicy(r2.stdout, [ID]).get(ID)).toBe("mismatch");
    expect(readFileSync(join(dir, "log"), "utf8").match(/^update --restart=no /gm)!.length).toBe(1);
  });
});

(HAS_OPENSSL ? describe : describe.skip)("fallback certificate, executed with real openssl on a fixture acme.json", () => {
  function makeCert(cn: string): { cert: string; key: string; serial: string } {
    const kp = join(dir, `${cn}.key`);
    const cp = join(dir, `${cn}.crt`);
    const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", kp, "-out", cp, "-subj", `/CN=${cn}`, "-days", "30"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const serial = (spawnSync("openssl", ["x509", "-in", cp, "-noout", "-serial"], { encoding: "utf8" }).stdout.trim().replace(/^serial=/, "") || "").toUpperCase();
    return { cert: readFileSync(cp).toString("base64"), key: readFileSync(kp).toString("base64"), serial };
  }
  it("copies the certificate and key to the proxy's directory (key 0600), prints serials only, and reports hosts it has none for", () => {
    const a = makeCert("a.example.com");
    const b = makeCert("b.example.com");
    const acme = {
      letsencrypt: {
        Account: { Email: "x@example.com", Registration: { body: {} }, PrivateKey: "SECRETACCOUNTKEY", KeyType: "4096" },
        Certificates: [
          { domain: { main: "a.example.com", sans: ["www.a.example.com"] }, certificate: a.cert, key: a.key, Store: "default" },
          { domain: { main: "b.example.com" }, certificate: b.cert, key: b.key, Store: "default" },
        ],
      },
    };
    writeFileSync(join(dir, "acme.json"), JSON.stringify(acme, null, 2));
    const dyn = join(dir, "dynamic");
    mkdirSync(dyn);
    const script = buildFallbackInstallScript({ hosts: ["a.example.com", "c.example.com"], acmePath: join(dir, "acme.json") }).replaceAll(PROXY_DYNAMIC_DIR, dyn);
    const r = run(script);
    const res = parseFallbackInstall(r.stdout, ["a.example.com", "c.example.com"])!;
    expect(res.get("a.example.com")).toEqual({ outcome: "installed", serial: a.serial, notAfter: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    // the end date is read from the certificate itself, so a valid one is kept instead of replaced
    expect(new Date(res.get("a.example.com")!.notAfter!).getTime()).toBeGreaterThan(Date.now());
    expect(res.get("c.example.com")).toEqual({ outcome: "absent", serial: null });
    const certDir = join(dyn, "certs");
    expect(readdirSync(certDir).sort()).toEqual(["fb-a-example-com.crt", "fb-a-example-com.key"]);
    expect(statSync(join(certDir, "fb-a-example-com.key")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dyn, "tls-fb-a-example-com.yml"), "utf8")).toBe("tls:\n  certificates:\n    - certFile: /dynamic/certs/fb-a-example-com.crt\n      keyFile: /dynamic/certs/fb-a-example-com.key\n");
    // the certificate written is the one Coolify held, byte for byte
    expect(readFileSync(join(certDir, "fb-a-example-com.crt"))).toEqual(Buffer.from(a.cert, "base64"));
    // key bytes and the account key never reach what the script prints
    expect(r.stdout + r.stderr).not.toContain(a.key);
    expect(r.stdout + r.stderr).not.toContain(Buffer.from(a.key, "base64").toString().split("\n")[1]);
    expect(r.stdout).not.toContain("SECRETACCOUNTKEY");
    // removing it takes away exactly those files
    const rm = run(buildFallbackRemoveScript(["a.example.com"]).replaceAll(PROXY_DYNAMIC_DIR, dyn));
    expect(rm.stdout).toContain("TUGRA_IP_FALLBACK_REMOVED");
    expect(existsSync(join(dyn, "tls-fb-a-example-com.yml"))).toBe(false);
    expect(readdirSync(certDir)).toEqual([]);
  });
  it("a missing acme.json is `noacme` for every host and writes nothing", () => {
    const dyn = join(dir, "dynamic");
    mkdirSync(dyn);
    const r = run(buildFallbackInstallScript({ hosts: ["a.example.com"], acmePath: join(dir, "none.json") }).replaceAll(PROXY_DYNAMIC_DIR, dyn));
    expect(parseFallbackInstall(r.stdout, ["a.example.com"])!.get("a.example.com")).toEqual({ outcome: "noacme", serial: null });
    expect(readdirSync(dyn)).toEqual([]);
  });
  it("a certificate that is not base64 is `bad` and leaves no half-written file", () => {
    writeFileSync(join(dir, "acme.json"), JSON.stringify({ le: { Certificates: [{ domain: { main: "a.example.com" }, certificate: "@@@", key: "@@@" }] } }, null, 2));
    const dyn = join(dir, "dynamic");
    mkdirSync(dyn);
    const r = run(buildFallbackInstallScript({ hosts: ["a.example.com"], acmePath: join(dir, "acme.json") }).replaceAll(PROXY_DYNAMIC_DIR, dyn));
    expect(parseFallbackInstall(r.stdout, ["a.example.com"])!.get("a.example.com")!.outcome).toBe("absent");
    expect(existsSync(join(dyn, "certs")) ? readdirSync(join(dyn, "certs")) : []).toEqual([]);
  });
});

describe("served-certificate check, executed against a fake openssl", () => {
  it("prints the serial and issuer of what the box serves", () => {
    writeBin("openssl", `case "$1" in s_client) echo fake;; x509) printf 'serial=0A1B\\nissuer=C=US, O=Let\\047s Encrypt, CN=R11\\n';; esac`);
    const r = run(buildNewCertCheckScript("a.example.com"));
    expect(parseNewCertCheck(r.stdout, "a.example.com")).toEqual({ state: "served", serial: "0A1B", issuer: "C=US, O=Let s Encrypt, CN=R11" });
  });
  it("no openssl and no answer are different results", () => {
    expect(parseNewCertCheck(run(buildNewCertCheckScript("a.example.com"), { PATH: bin }).stdout, "a.example.com")).toEqual({ state: "noopenssl" });
    writeBin("openssl", "exit 1");
    expect(parseNewCertCheck(run(buildNewCertCheckScript("a.example.com")).stdout, "a.example.com")).toEqual({ state: "none" });
  });
});

describe("the database fingerprint script", () => {
  const rec = { kind: "recorded" as const, ctr };
  const identBin = `
case "$1" in
  inspect) case "$2" in -f) case "$3" in *State.Running*) echo true;; *) echo "/\${CTR_NAME:-abc-20261125T101010}|\${CTR_IMAGE:-abc:1234}";; esac;; *) exit 0;; esac;;
  exec) shift; while :; do case "$1" in -i) shift;; -e) shift 2;; *) break;; esac; done; shift; exec "$@";;
esac
`;
  const fakePsql = `
case "$*" in *"select 1"*) echo \${PSQL_PROBE:-1}; exit \${PSQL_RC:-0};; esac
in=$(cat)
case "$in" in
  *pg_class*) printf "select 'public.users', count(*) from public.users;\\nselect 'public.orders', count(*) from public.orders;\\n";;
  *) printf 'public.users|%s\\npublic.orders|%s\\n' "\${USERS:-5}" "\${ORDERS:-10}";;
esac
`;
  const fakeMysql = `
in=$(cat)
case "$in" in
  "select 1") echo \${MY_PROBE:-1}; exit \${MY_RC:-0};;
  *information_schema*) printf "select 'db.t', count(*) from db.t;\\n";;
  *) printf 'db.t|%s\\n' "\${ROWS:-3}";;
esac
`;
  const setup = () => {
    writeBin("docker", identBin);
    writeBin("psql", fakePsql);
    writeBin("mysql", fakeMysql);
    writeBin("redis-cli", 'if [ -n "${REDISCLI_AUTH:-}" ] && [ "$REDISCLI_AUTH" = "${REDIS_PW_OK:-}" ]; then echo PONG; else echo "NOAUTH Authentication required."; fi');
    writeBin("mongosh", "echo 1");
  };

  it("is read-only: it removes nothing, writes no file, and never asks docker for an environment", () => {
    const s = buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }, { engine: "REDIS", ref: { kind: "name", name: "tugra_db_x" } }]);
    expect(s).not.toMatch(/docker\s+(rm|kill|prune|rmi|system|volume|update|stop|start|run)\b/);
    expect(s).not.toMatch(/\.Config\.Env|printenv|--env|\s-e\s+\S*=/);
    expect(s).not.toMatch(/rm\s+-[a-z]*r|>\s*\/(?!dev\/null)|>>/);
    expect(spawnSync("/bin/sh", ["-n", "-c", s]).status).toBe(0);
  });
  it("the Postgres count session lifts the database's own statement_timeout for itself (a 10 s limit cut the count of a big table), before every count", () => {
    const s = buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]);
    const body = s.slice(s.indexOf("pgcounts() {"), s.indexOf("mycounts() {"));
    expect(body).toMatch(/echo "set statement_timeout = 0;"; \$DX -i "\$1" sh -c/);
    expect(body.indexOf("set statement_timeout = 0;")).toBeLessThan(body.indexOf("SQL"));
    expect(body).toMatch(/\} \| \$DX -i "\$1" sh -c/);
    expect(s).not.toMatch(/alter (database|role|system)/i);
  });
  it("refuses an engine it cannot check, a bad recorded container and a hostile name before anything runs", () => {
    expect(() => buildDbFingerprintScript([{ engine: "CLICKHOUSE" as never, ref: rec }])).toThrow();
    expect(() => buildDbFingerprintScript([{ engine: "POSTGRES", ref: { kind: "recorded", ctr: { ...ctr, id: "short" } } }])).toThrow();
    expect(() => buildDbFingerprintScript([{ engine: "POSTGRES", ref: { kind: "name", name: "x; id" } }])).toThrow();
  });
  it("counts every table inside the container and prints only numbers and a hash: the password and the table names stay in the container", () => {
    setup();
    const r = run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]), { POSTGRES_PASSWORD: "pw-canary-9f2", USERS: "5", ORDERS: "10" });
    const fp = parseDbFingerprint(r.stdout, [ID])!.get(ID)!;
    expect(fp).toMatchObject({ level: "counts", state: "ok", tables: 2, rows: 15 });
    const want = createHash("sha256").update("public.orders|10\npublic.users|5\n").digest("hex");
    expect(fp.hash).toBe(want);
    expect(r.stdout + r.stderr).not.toMatch(/pw-canary|users|orders/);
  });
  it("a changed row count changes the hash, an unchanged database prints the same line", () => {
    setup();
    const a = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]), { USERS: "5" }).stdout, [ID])!.get(ID)!;
    const b = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]), { USERS: "5" }).stdout, [ID])!.get(ID)!;
    const c = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]), { USERS: "6" }).stdout, [ID])!.get(ID)!;
    expect(sameDatabase(a, b)).toBe(true);
    expect(sameDatabase(a, c)).toBe(false);
  });
  it("mysql and mariadb are counted the same way, and a server that asks for a password still counts as answering for the redis family and mongo", () => {
    setup();
    const my = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "MYSQL", ref: rec }]), { MYSQL_ROOT_PASSWORD: "x" }).stdout, [ID])!.get(ID)!;
    expect(my).toMatchObject({ level: "counts", state: "ok", tables: 1, rows: 3 });
    const alive = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "REDIS", ref: rec }, { engine: "MONGO", ref: { kind: "name", name: "tugra_db_m" } }]), { REDIS_PASSWORD: "rp", REDIS_PW_OK: "rp" }).stdout, [ID, "tugra_db_m"])!;
    expect(alive.get(ID)).toMatchObject({ level: "alive", state: "ok", tables: null, rows: null });
    expect(alive.get("tugra_db_m")).toMatchObject({ level: "alive", state: "ok" });
  });
  it("a wrong or missing password is login_failed, never alive: NOAUTH proves nothing", () => {
    setup();
    const bad = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "REDIS", ref: rec }]), { REDIS_PASSWORD: "wrong", REDIS_PW_OK: "rp" }).stdout, [ID])!.get(ID)!;
    expect(bad).toMatchObject({ level: "alive", state: "login_failed" });
    const none = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "REDIS", ref: rec }])).stdout, [ID])!.get(ID)!;
    expect(none.state).toBe("login_failed");
    expect(sameDatabase(null, bad)).toBe(false);
  });
  it("a refused role or password, an engine that is not up yet and a query that fails after the login are three different states", () => {
    setup();
    const state = (env: Record<string, string>, engine: "POSTGRES" | "MYSQL" = "POSTGRES", waitSecs = 0) => parseDbFingerprint(run(buildDbFingerprintScript([{ engine, ref: rec }], { waitSecs }), env).stdout, [ID])!.get(ID)!.state;
    writeBin("psql", `case "$*" in *"select 1"*) echo "$PSQL_ERR" >&2; exit 2;; esac; exit 3`);
    expect(state({ PSQL_ERR: 'FATAL:  role "tugra" does not exist' })).toBe("login_failed");
    expect(state({ PSQL_ERR: 'FATAL:  password authentication failed for user "x"' })).toBe("login_failed");
    expect(state({ PSQL_ERR: "FATAL:  the database system is starting up" })).toBe("not_ready");
    expect(state({ PSQL_ERR: "connection to server at 10.0.0.2, port 5432 failed: Connection refused" })).toBe("not_ready");
    expect(state({ PSQL_ERR: "psql: something nobody knows" })).toBe("failed");
    writeBin("psql", fakePsql);
    // the probe passes but the counting query fails: the login is proven, the state is `failed`
    writeBin("psql", `case "$*" in *"select 1"*) echo 1;; *) exit 2;; esac`);
    expect(state({})).toBe("failed");
  });
  it("waits for the engine to open: not ready twice, then ok within the bound; never past the bound; a refused login ends the wait at once", () => {
    setup();
    const counter = join(dir, "n");
    writeFileSync(counter, "0");
    writeBin("sleep", "true");
    writeBin("psql_real", fakePsql);
    writeBin("psql", `case "$*" in *"select 1"*) n=$(cat ${counter}); echo $((n+1)) > ${counter}; if [ "$n" -lt 2 ]; then echo "FATAL:  the database system is starting up" >&2; exit 2; fi; echo 1;; *) exec psql_real "$@";; esac`);
    const ok = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }], { waitSecs: 30 })).stdout, [ID])!.get(ID)!;
    expect(ok.state).toBe("ok");
    expect(readFileSync(counter, "utf8").trim()).toBe("3");
    writeBin("psql", `case "$*" in *"select 1"*) echo "FATAL:  the database system is starting up" >&2; exit 2;; esac`);
    expect(parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }], { waitSecs: 6 })).stdout, [ID])!.get(ID)!.state).toBe("not_ready");
    writeFileSync(counter, "0");
    writeBin("psql", `echo x >> ${counter}; echo 'FATAL:  role "r" does not exist' >&2; exit 2`);
    expect(parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }], { waitSecs: 60 })).stdout, [ID])!.get(ID)!.state).toBe("login_failed");
    expect(readFileSync(counter, "utf8").trim().split("\n").length).toBeLessThanOrEqual(2);
  });
  it("a password kept in a file (POSTGRES_PASSWORD_FILE, MYSQL_ROOT_PASSWORD_FILE) is the password that is proven; a wrong one is login_failed", () => {
    setup();
    const pwFile = join(dir, "pw-file");
    writeFileSync(pwFile, "file-pw-1");
    writeBin("psql", `case "$*" in *"select 1"*) if [ "$PGPASSWORD" = file-pw-1 ]; then echo 1; else echo 'FATAL:  password authentication failed for user "u"' >&2; exit 2; fi;; esac`);
    const pg = (env: Record<string, string>) => parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]), env).stdout, [ID])!.get(ID)!.state;
    expect(pg({ POSTGRES_PASSWORD_FILE: pwFile })).toBe("ok");
    expect(pg({})).toBe("login_failed");
    writeFileSync(pwFile, "stale");
    expect(pg({ POSTGRES_PASSWORD_FILE: pwFile })).toBe("login_failed");
    writeFileSync(pwFile, "file-pw-1");
    writeBin("mysql", `in=$(cat); case "$*" in *-pfile-pw-1*) echo 1;; *) echo "ERROR 1045 (28000): Access denied for user 'root'" >&2; exit 1;; esac`);
    const my = (env: Record<string, string>) => parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "MYSQL", ref: rec }]), env).stdout, [ID])!.get(ID)!.state;
    expect(my({ MYSQL_ROOT_PASSWORD_FILE: pwFile })).toBe("ok");
    expect(my({})).toBe("login_failed");
  });
  it("a mongo password with spaces or glob characters reaches the client as one word", () => {
    setup();
    writeBin("mongosh", `n=0; for a in "$@"; do if [ "$a" = "p w *" ]; then n=1; fi; done; echo "$n"`);
    const r = run(buildDbFingerprintScript([{ engine: "MONGO", ref: { kind: "name", name: "tugra_db_m" } }]), { MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: "p w *" });
    expect(parseDbFingerprint(r.stdout, ["tugra_db_m"])!.get("tugra_db_m")!.state).toBe("ok");
  });
  it("dbVerifyReason names the cause: a refused login, an engine that did not open, or rows that differ", () => {
    const fp = (state: DbFingerprint["state"]): DbFingerprint => ({ level: "counts", state, tables: 1, rows: 1, hash: "d".repeat(64) });
    expect(dbVerifyReason(fp("ok"), fp("login_failed"))).toBe("login_failed");
    expect(dbVerifyReason(fp("ok"), fp("not_ready"))).toBe("not_ready");
    expect(dbVerifyReason(fp("ok"), null)).toBe("not_ready");
    expect(dbVerifyReason(fp("login_failed"), fp("ok"))).toBe("login_failed");
    expect(dbVerifyReason(fp("ok"), fp("ok"))).toBe("differs");
    expect(dbVerifyReason(fp("ok"), fp("failed"))).toBe("differs");
  });
  it("dbBeforeReason says why the reading before the switch is not usable: a refused login, an engine that did not open, or rows that could not be read", () => {
    const fp = (state: DbFingerprint["state"]): DbFingerprint => ({ level: "counts", state, tables: null, rows: null, hash: null });
    expect(dbBeforeReason(fp("login_failed"))).toBe("login_failed");
    expect(dbBeforeReason(fp("not_ready"))).toBe("not_ready");
    expect(dbBeforeReason(fp("absent"))).toBe("not_ready");
    expect(dbBeforeReason(fp("failed"))).toBe("unreadable");
    expect(dbBeforeReason(fp("mismatch"))).toBe("unreadable");
    // no answer at all (the read timed out or its output was cut): nothing could be compared
    expect(dbBeforeReason(null)).toBe("unreadable");
    expect(dbBeforeReason(undefined)).toBe("unreadable");
  });
  // a redis-cli that answers PONG for the password in REDISCLI_AUTH and tells INFO persistence / keyspace like a real server
  const fakeRedis = `case "$1" in
  ping) if [ -n "\${REDISCLI_AUTH:-}" ] && [ "$REDISCLI_AUTH" = "\${REDIS_PW_OK:-}" ]; then echo PONG; else echo "NOAUTH Authentication required."; fi;;
  info) case "$2" in persistence) printf '# Persistence\\r\\nloading:0\\r\\naof_enabled:%s\\r\\n' "\${AOF:-1}";; keyspace) printf '# Keyspace\\r\\ndb0:keys=%s,expires=%s,avg_ttl=0\\r\\ndb1:keys=2,expires=0,avg_ttl=0\\r\\n' "\${KEYS:-10}" "\${EXPIRES:-4}";; esac;;
esac`;
  it("the redis family: reads whether the append-only file is on and how many keys it holds (and how many never expire), and prints no value", () => {
    setup();
    writeBin("redis-cli", fakeRedis);
    const one = (env: Record<string, string>) => parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "REDIS", ref: rec }]), { REDIS_PASSWORD: "rp-canary", REDIS_PW_OK: "rp-canary", ...env }).stdout, [ID])!.get(ID)!;
    const on = one({});
    expect(on).toMatchObject({ level: "alive", state: "ok", tables: 8, rows: 12 });
    expect(on.hash).toBe(createHash("sha256").update("aof=1").digest("hex"));
    expect(one({ AOF: "0" }).hash).toBe(createHash("sha256").update("aof=0").digest("hex"));
    const raw = run(buildDbFingerprintScript([{ engine: "REDIS", ref: rec }]), { REDIS_PASSWORD: "rp-canary", REDIS_PW_OK: "rp-canary" });
    expect(raw.stdout + raw.stderr).not.toMatch(/rp-canary/);
  });
  it("the redis family: an append-only file that is off where it was on, or fewer keys than can have expired, never passes", () => {
    const fp = (aof: string, keys: number, never: number, state: DbFingerprint["state"] = "ok"): DbFingerprint => ({ level: "alive", state, tables: never, rows: keys, hash: createHash("sha256").update(`aof=${aof}`).digest("hex") });
    const before = fp("1", 12, 8);
    expect(sameDatabase(before, fp("1", 12, 8))).toBe(true);
    // keys that had a TTL may be gone
    expect(sameDatabase(before, fp("1", 9, 8))).toBe(true);
    // a key that never expires is gone: an older snapshot was loaded
    expect(sameDatabase(before, fp("1", 9, 5))).toBe(false);
    // no append-only file where Coolify had one
    expect(sameDatabase(before, fp("0", 12, 8))).toBe(false);
    expect(dbVerifyReason(before, fp("0", 12, 8))).toBe("persistence_differs");
    expect(dbVerifyReason(before, fp("1", 9, 5))).toBe("differs");
    // keys were counted at Coolify and cannot be read at Tugra: not a pass
    expect(sameDatabase(before, { level: "alive", state: "ok", tables: null, rows: null, hash: null })).toBe(false);
    // Coolify's side showed no numbers: nothing to compare, the engine answering is all there is
    expect(sameDatabase({ level: "alive", state: "ok", tables: null, rows: null, hash: null }, fp("1", 3, 3))).toBe(true);
  });
  it("Tugra's own container is probed with the password Tugra knows, not with a variable the container may not have; the password is never printed", () => {
    setup();
    writeBin("redis-cli", fakeRedis);
    const named = (login?: { password: string }): Parameters<typeof buildDbFingerprintScript>[0] => [{ engine: "REDIS", ref: { kind: "name", name: "tugra_db_r", ...(login ? { login } : {}) } }];
    // no REDIS_PASSWORD in the container (Tugra's redis has none): without the record's login it cannot be proven, with it it is
    expect(parseDbFingerprint(run(buildDbFingerprintScript(named()), { REDIS_PW_OK: "known-pw" }).stdout, ["tugra_db_r"])!.get("tugra_db_r")!.state).toBe("login_failed");
    const r = run(buildDbFingerprintScript(named({ password: "known-pw" })), { REDIS_PW_OK: "known-pw" });
    expect(parseDbFingerprint(r.stdout, ["tugra_db_r"])!.get("tugra_db_r")).toMatchObject({ state: "ok", level: "alive", rows: 12 });
    expect(r.stdout + r.stderr).not.toMatch(/known-pw/);
    // a wrong password of the record is a refused login
    expect(parseDbFingerprint(run(buildDbFingerprintScript(named({ password: "other" })), { REDIS_PW_OK: "known-pw" }).stdout, ["tugra_db_r"])!.get("tugra_db_r")!.state).toBe("login_failed");
    // the record's password never lands on a command line: only the variable NAMES are passed to docker
    expect(buildDbFingerprintScript(named({ password: "known-pw" }))).not.toContain("known-pw");
    writeBin("psql", `case "$*" in *"select 1"*) if [ "$PGPASSWORD" = rec-pw ] && echo "$*" | grep -q -- "-U rec-user"; then echo 1; else echo 'FATAL:  password authentication failed for user "x"' >&2; exit 2; fi;; *) echo 'public.t|1';; esac`);
    const pg = parseDbFingerprint(run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: { kind: "name", name: "tugra_db_p", login: { user: "rec-user", password: "rec-pw", database: "d" } } }])).stdout, ["tugra_db_p"])!.get("tugra_db_p")!;
    expect(pg.state).toBe("ok");
  });
  it("a container that is gone or that is not the recorded one is never read, and a login that fails is `failed`, not a pass", () => {
    setup();
    const gone = run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]), { CTR_NAME: "other-name" });
    expect(parseDbFingerprint(gone.stdout, [ID])!.get(ID)).toMatchObject({ state: "mismatch" });
    writeBin("psql", "exit 2");
    const failed = run(buildDbFingerprintScript([{ engine: "POSTGRES", ref: rec }]));
    expect(parseDbFingerprint(failed.stdout, [ID])!.get(ID)).toMatchObject({ level: "counts", state: "failed", hash: null });
  });
  it("the parser ignores refs it did not ask for, malformed lines and cut output", () => {
    const line = (ref: string, st: string) => `TUGRA_IP_DBFP|${ref}|counts|${st}|2|15|${"d".repeat(64)}`;
    expect(parseDbFingerprint(`${line(ID, "ok")}\n${line(ID2, "ok")}\nTUGRA_IP_DBFP|${ID}|bogus`, [ID])!.size).toBe(1);
    expect(parseDbFingerprint(line(ID, "weird"), [ID])!.size).toBe(0);
    expect(parseDbFingerprint(`${line(ID, "ok")}\n…(truncated)`, [ID])).toBeNull();
  });
  it("sameDatabase: counts need both sides read and equal, alive needs the Tugra side to answer, anything unread is a failure", () => {
    const ok = (o: Partial<DbFingerprint> = {}): DbFingerprint => ({ level: "counts", state: "ok", tables: 2, rows: 15, hash: "d".repeat(64), ...o });
    expect(sameDatabase(ok(), ok())).toBe(true);
    expect(sameDatabase(ok(), ok({ rows: 16 }))).toBe(false);
    expect(sameDatabase(ok(), ok({ hash: "e".repeat(64) }))).toBe(false);
    expect(sameDatabase(null, ok())).toBe(false);
    expect(sameDatabase(ok({ state: "failed" }), ok())).toBe(false);
    expect(sameDatabase(ok(), ok({ state: "failed" }))).toBe(false);
    expect(sameDatabase(ok(), null)).toBe(false);
    expect(sameDatabase(null, { level: "alive", state: "ok", tables: null, rows: null, hash: null })).toBe(true);
    expect(sameDatabase(null, { level: "alive", state: "failed", tables: null, rows: null, hash: null })).toBe(false);
  });
  it("which engines are counted and which only asked", () => {
    expect(["POSTGRES", "MYSQL", "MARIADB"].map((e) => checkLevelOf(e as never))).toEqual(["counts", "counts", "counts"]);
    expect(["REDIS", "KEYDB", "DRAGONFLY", "MONGO"].map((e) => checkLevelOf(e as never))).toEqual(["alive", "alive", "alive", "alive"]);
  });
});
