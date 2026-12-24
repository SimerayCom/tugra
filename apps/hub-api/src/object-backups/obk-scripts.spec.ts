import { spawnSync } from "node:child_process";
import {
  OBK_BASE_FLAGS,
  OBK_FG_FLAGS,
  OBK_LIFECYCLE,
  OBK_LIFECYCLE_JSON,
  OBK_RUN_FLAGS,
  buildObkCleanupScript,
  buildObkProbeScript,
  buildObkStartScript,
  buildObkStatusScript,
  obkContainerName,
  obkVolumeName,
  type ObkDest,
  type ObkSource,
} from "./obk-scripts";
import { OBK_HELPER_SCRIPT } from "./obk-helper-script";

const RUN = "ckrunid0123456789abcdefg";
// Hostile on purpose: quotes, $(...), backticks, spaces, a semicolon.
const MINIO_AK = `ak'$(touch /tmp/pwn)\`id\``;
const MINIO_SK = `sk"; rm -rf / #'x`;
const S3_AK = "S3ACCESSKEYID";
const S3_SK = "s3/secret+key==";
const PASS = `pass'phrase$(whoami)"x`;

const compose = (over: Partial<ObkSource> = {}): ObkSource => ({ target: { kind: "compose", project: "svc-abc123", service: null }, port: 9000, accessKey: MINIO_AK, secretKey: MINIO_SK, ...over });
const dest = (over: Partial<ObkDest> = {}): ObkDest => ({ endpoint: "fsn1.your-objectstorage.com", accessKey: S3_AK, secretKey: S3_SK, bucket: "tugra-objbk", prefix: "t1/srv/", passphrase: PASS, limitMiBps: 20, ...over });

const dockerRunLines = (script: string): string => script.split("\n").filter((l) => /docker run|^\s+\$RUN_FLAGS|--entrypoint|^\s+--log-driver|^\s+-e /.test(l)).join("\n");

describe("object backup scripts: no secret on any argv", () => {
  const script = buildObkStartScript({ runId: RUN, source: compose(), dest: dest(), buckets: ["data", "media"] });

  it("the credentials and the passphrase appear only in export lines; every docker run passes them by NAME", () => {
    for (const secret of [MINIO_AK, MINIO_SK, S3_AK, S3_SK, PASS, encodeURIComponent(MINIO_SK), encodeURIComponent(S3_SK)]) {
      const hits = script.split("\n").filter((l) => l.includes(secret));
      for (const l of hits) expect(l).toMatch(/^export (MC_HOST_src|MC_HOST_dst|OBK_PASS)=/);
    }
    expect(OBK_RUN_FLAGS).toMatch(/-e MC_HOST_src -e MC_HOST_dst/);
    expect(OBK_RUN_FLAGS).toMatch(/-e OBK_PASS(?!=)/);
    expect(OBK_RUN_FLAGS).not.toMatch(/OBK_PASS=|MC_HOST_(src|dst)=/);
    expect(dockerRunLines(script)).not.toContain(PASS);
  });

  it("every shell metacharacter of a secret is quoted (the script parses, the quoted value round-trips)", () => {
    const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(r.status).toBe(0);
    // Evaluate only the export lines in a clean shell and read the values back.
    const exports = script.split("\n").filter((l) => /^export OBK_PASS=/.test(l));
    const out = spawnSync("bash", ["-c", `${exports.join("\n")}\nprintf %s "$OBK_PASS"`], { encoding: "utf8" });
    expect(out.stdout).toBe(PASS);
  });

  it("the hardened helper: caps dropped, read-only root, noexec tmpfs, no socket / host mount / host network, own image, pinned limits", () => {
    for (const f of [OBK_RUN_FLAGS, OBK_FG_FLAGS]) {
      expect(f).toContain("--cap-drop ALL");
      expect(f).toContain("--security-opt no-new-privileges");
      expect(f).toContain("--read-only");
      expect(f).toMatch(/--tmpfs \/tmp:rw,noexec,nosuid/);
      expect(f).toContain("--pids-limit");
      expect(f).toMatch(/--memory \d+m/);
      expect(f).not.toMatch(/--privileged|docker\.sock|--network host|--pid host/);
    }
    expect(OBK_RUN_FLAGS).toMatch(/--cpus 1/);
    expect(OBK_BASE_FLAGS).toContain("--pull never");
    expect(script).toContain('"$IMG"');
    expect(script).toContain("TUGRA_AGENT_IMAGE");
    expect(script).not.toMatch(/-v \/(var|etc|root|home)|docker\.sock|--privileged/);
    expect(script).toMatch(/-v tugra-objbk-w-ckrunid0123456789abcdefg:\/work/); // a named docker volume, not a host path
  });

  it("the helper script is the constant, handed over base64 and expanded into ONE bash -c argument", () => {
    const m = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(script);
    expect(m).not.toBeNull();
    expect(Buffer.from(m![1], "base64").toString("utf8")).toBe(OBK_HELPER_SCRIPT);
    expect(script).toContain('--entrypoint bash "$IMG" -c "$SCRIPT"');
  });

  it("the rate limit reaches the helper and mc is invoked with --limit-upload AND --limit-download", () => {
    expect(script).toMatch(/-e OBK_LIMIT='20'/);
    expect(buildObkStartScript({ runId: RUN, source: compose(), dest: dest({ limitMiBps: 7 }), buckets: [] })).toMatch(/-e OBK_LIMIT='7'/);
    expect(OBK_HELPER_SCRIPT).toMatch(/--limit-upload "\$LIM" pipe/);
    expect(OBK_HELPER_SCRIPT).toMatch(/--limit-download "\$LIM" cat/);
    expect(OBK_HELPER_SCRIPT).toContain('LIM="${OBK_LIMIT:-20}Mi"');
  });

  it("is detached, labelled, log-capped; the work volume is created first", () => {
    expect(script).toContain(`docker run -d --name tugra-objbk-${RUN}`);
    expect(script).toContain("--label tugra.role=objbk");
    expect(script).toContain("--log-opt max-size=10m --log-opt max-file=2");
    expect(script.indexOf("docker volume create")).toBeLessThan(script.indexOf("docker run -d"));
    expect(script).toContain("TUGRA_OBK_START_END");
  });

  it("the MinIO is reached over its own network (discovered), host-network falls back to host.docker.internal", () => {
    expect(script).toContain("label=com.docker.compose.project=svc-abc123");
    expect(script).toContain('NETFLAG="--network $NET"');
    expect(script).toContain('IP="host.docker.internal"');
    expect(script).toContain("TUGRA_OBK_ERR minio-not-found");
    expect(script).toContain("TUGRA_OBK_ERR minio-not-running");
    const container = buildObkStartScript({ runId: RUN, source: compose({ target: { kind: "container", name: "tugra_ckapp0123456789abcdef" } }), dest: dest(), buckets: [] });
    expect(container).toContain("name=^tugra_ckapp0123456789abcdef$");
    expect(container).not.toContain("com.docker.compose.project");
  });

  it("with no service named, the first MinIO or Mahzen server container of the project is found by its image (never mc, never a console)", () => {
    const line = buildObkStartScript({ runId: RUN, source: compose(), dest: dest(), buckets: [] }).split("\n").find((l) => l.startsWith('CID="$(printf'))!;
    const pick = (rows: string[], own = " c1 c2 c3 ") => spawnSync("bash", ["-c", `L="$1"; OWN="$2"; ${line}; printf %s "$CID"`, "x", rows.join("\n"), own], { encoding: "utf8" }).stdout;
    expect(pick(["c1 minio/mc:latest createbuckets", "c2 ghcr.io/simeraycom/mahzen:0.1.0 storage"])).toBe("c2");
    expect(pick(["c1 minio/minio:RELEASE.2025 storage"])).toBe("c1");
    expect(pick(["c1 some/minio-console:1 ui", "c2 ghcr.io/simeraycom/mahzen-console:1 ui2", "c3 nginx web"])).toBe("");
    // a container that only has the labels (of its image) is not one of the project: it never gets the store's keys
    expect(pick(["c0 minio/minio:1 storage", "c1 minio/minio:1 storage"])).toBe("c1");
    expect(pick(["c0 minio/minio:1 storage"])).toBe("");
  });

  it("a named compose service is matched by label, not by image", () => {
    const s = buildObkStartScript({ runId: RUN, source: compose({ target: { kind: "compose", project: "svc-abc123", service: "minio-xcinex" } }), dest: dest(), buckets: [] });
    expect(s).toContain("-v svc='minio-xcinex'");
  });
});

describe("object backup scripts: bucket lifecycle and Object Lock", () => {
  it("lifecycle JSON: noncurrent versions 30 days, incomplete multipart 7 days, expired delete markers; never NewerNoncurrentVersions", () => {
    const rules = OBK_LIFECYCLE.Rules;
    expect(rules.find((r) => "NoncurrentVersionExpiration" in r)).toMatchObject({ NoncurrentVersionExpiration: { NoncurrentDays: 30 } });
    expect(rules.find((r) => "AbortIncompleteMultipartUpload" in r)).toMatchObject({ AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } });
    expect(rules.find((r) => "Expiration" in r)).toMatchObject({ Expiration: { ExpiredObjectDeleteMarker: true } });
    expect(OBK_LIFECYCLE_JSON).not.toMatch(/NewerNoncurrentVersions/);
    expect(JSON.parse(OBK_LIFECYCLE_JSON)).toEqual(OBK_LIFECYCLE);
    const s = buildObkStartScript({ runId: RUN, source: compose(), dest: dest(), buckets: [] });
    const m = /-e OBK_ILM_B64='([A-Za-z0-9+/=]+)'/.exec(s);
    expect(JSON.parse(Buffer.from(m![1], "base64").toString("utf8"))).toEqual(OBK_LIFECYCLE);
  });

  it("the helper makes the bucket idempotently, enables versioning, imports the lifecycle, and never enables Object Lock", () => {
    expect(OBK_HELPER_SCRIPT).toContain('mb --ignore-existing "dst/$DSTB"');
    expect(OBK_HELPER_SCRIPT).toContain('version enable "dst/$DSTB"');
    expect(OBK_HELPER_SCRIPT).toContain('ilm rule import "dst/$DSTB"');
    expect(OBK_HELPER_SCRIPT).not.toMatch(/--with-lock|object-lock|retention set|legalhold/i);
  });

  it("encryption is gpg symmetric AES256 with the passphrase from a FILE, never argv", () => {
    expect(OBK_HELPER_SCRIPT).toContain("--symmetric --cipher-algo AES256");
    expect(OBK_HELPER_SCRIPT).toContain("--passphrase-file $PP");
    expect(OBK_HELPER_SCRIPT).not.toMatch(/--passphrase[ =]/); // only --passphrase-file
    expect(OBK_HELPER_SCRIPT).toContain("unset OBK_PASS");
    expect(OBK_HELPER_SCRIPT).not.toMatch(/\beval\b/);
  });

  it("the helper script parses", () => {
    expect(spawnSync("bash", ["-n"], { input: OBK_HELPER_SCRIPT, encoding: "utf8" }).status).toBe(0);
  });
});

describe("object backup scripts: validation (fail before anything reaches a script)", () => {
  const base = { runId: RUN, source: compose(), dest: dest(), buckets: ["data"] };
  it("rejects a hostile run id, bucket, prefix, port, limit, project, service, container name", () => {
    expect(() => buildObkStartScript({ ...base, runId: "x; rm -rf /" })).toThrow(/run id/);
    expect(() => buildObkStartScript({ ...base, buckets: ["a'; touch /x #"] })).toThrow(/bucket/);
    expect(() => buildObkStartScript({ ...base, dest: dest({ bucket: "UPPER" }) })).toThrow(/bucket/);
    expect(() => buildObkStartScript({ ...base, dest: dest({ prefix: "../etc/" }) })).toThrow(/prefix/);
    expect(() => buildObkStartScript({ ...base, dest: dest({ prefix: "a$(id)/" }) })).toThrow(/prefix/);
    expect(() => buildObkStartScript({ ...base, source: compose({ port: 0 }) })).toThrow(/port/);
    expect(() => buildObkStartScript({ ...base, source: compose({ port: 70000 }) })).toThrow(/port/);
    expect(() => buildObkStartScript({ ...base, dest: dest({ limitMiBps: 0 }) })).toThrow(/rate limit/);
    expect(() => buildObkStartScript({ ...base, dest: dest({ limitMiBps: 5000 }) })).toThrow(/rate limit/);
    expect(() => buildObkStartScript({ ...base, dest: dest({ passphrase: "" }) })).toThrow(/passphrase/);
    expect(() => buildObkStartScript({ ...base, source: compose({ target: { kind: "compose", project: "a b;c", service: null } }) })).toThrow(/project/);
    expect(() => buildObkStartScript({ ...base, source: compose({ target: { kind: "compose", project: "p", service: "x;y" } }) })).toThrow(/service/);
    expect(() => buildObkStartScript({ ...base, source: compose({ target: { kind: "container", name: "a;b" } }) })).toThrow(/container/);
    expect(() => buildObkStatusScript("bad id")).toThrow(/run id/);
    expect(() => buildObkCleanupScript("$(x)")).toThrow(/run id/);
  });

  it("a restore passes its prefix base64 and its flags as validated env, and the overwrite flag is explicit", () => {
    const s = buildObkStartScript({ ...base, restore: { bucket: "data", targetBucket: "data-restored", prefix: "a b/\"'$x", overwrite: false } });
    expect(s).toContain("-e OBK_MODE='restore'");
    expect(s).toContain("-e OBK_RS_OVERWRITE='0'");
    expect(s).toContain(`-e OBK_RS_PFX_B64='${Buffer.from("a b/\"'$x", "utf8").toString("base64")}'`);
    expect(buildObkStartScript({ ...base, restore: { bucket: "data", targetBucket: "data-restored", prefix: "", overwrite: true } })).toContain("-e OBK_RS_OVERWRITE='1'");
    expect(() => buildObkStartScript({ ...base, restore: { bucket: "data", targetBucket: "X;y", prefix: "", overwrite: false } })).toThrow(/bucket/);
  });
});

describe("object backup scripts: probe, status, cleanup", () => {
  it("the probe is foreground, base64-wraps mc output and carries no passphrase", () => {
    const s = buildObkProbeScript(compose(), { endpoint: "fsn1.your-objectstorage.com", accessKey: S3_AK, secretKey: S3_SK });
    expect(s).toContain("TUGRA_OBK_OUT");
    expect(s).toContain("base64");
    expect(s).not.toContain("OBK_PASS");
    expect(s).toContain("TUGRA_OBK_PROBE_END");
    expect(buildObkProbeScript(compose(), null)).not.toContain("export MC_HOST_dst");
    expect(spawnSync("bash", ["-n"], { input: s, encoding: "utf8" }).status).toBe(0);
  });

  it("the status script needs no credentials and prints state + the bounded marker lines", () => {
    const s = buildObkStatusScript(RUN);
    expect(s).not.toMatch(/MC_HOST|OBK_PASS|export/);
    expect(s).toContain(`docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' tugra-objbk-${RUN}`);
    expect(s).toContain("tail -n 250");
    expect(s).toContain("TUGRA_OBK_STATUS_END");
  });

  it("cleanup removes the helper container and its work volume", () => {
    const s = buildObkCleanupScript(RUN);
    expect(s).toContain(`label=tugra.objbk=${RUN}`);
    expect(s).toContain(`docker volume rm -f ${obkVolumeName(RUN)}`);
    expect(obkContainerName(RUN)).toBe(`tugra-objbk-${RUN}`);
  });
});
