import { asErrorCode, parseObkProbe, parseObkStarted, parseObkStatus } from "./obk-parse";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const BUCKET = "TUGRA_OBK BUCKET data status=ok src=2:10 up=2:10 del=0 skip=0 fail=0 kept=0 dst=2:142 man=2:10 mstate=missing vs=2:2:2 err=- issues=-";

describe("parseObkStatus", () => {
  it("reads state, a bucket result line, progress and the final marker", () => {
    const out = ["TUGRA_OBK_STATE exited 0", "TUGRA_OBK SETUP lifecycle=ok", BUCKET, "TUGRA_OBK PROG data 100/400 5000", "TUGRA_OBK DONE buckets=1", "TUGRA_OBK_STATUS_END"].join("\n");
    const st = parseObkStatus(out);
    expect(st).toMatchObject({ complete: true, state: "exited", exitCode: 0, lifecycle: "ok", done: true, error: null });
    expect(st.progress).toEqual({ bucket: "data", done: 100, total: 400, bytes: 5000 });
    expect(st.buckets).toHaveLength(1);
    expect(st.buckets[0]).toMatchObject({ bucket: "data", status: "ok", srcObjects: 2, srcBytes: 10, uploaded: 2, uploadedBytes: 10, dstObjects: 2, dstBytes: 142, manifestObjects: 2, manifestState: "missing", verified: { sampled: 2, ok: 2, md5Checked: 2 }, errorCode: null, issues: [] });
  });

  it("parses issues, an error code and a partial bucket", () => {
    const line = "TUGRA_OBK BUCKET media status=partial src=9:900 up=1:5 del=1 skip=0 fail=2 kept=6 dst=9:1200 man=7:700 mstate=ok vs=3:2:3 err=access-denied issues=upload-failed,sample-mismatch";
    const st = parseObkStatus(`TUGRA_OBK_STATE running 0\n${line}\nTUGRA_OBK_STATUS_END`);
    expect(st.buckets[0]).toMatchObject({ bucket: "media", status: "partial", failed: 2, kept: 6, errorCode: "access-denied", issues: ["upload-failed", "sample-mismatch"] });
    expect(st.done).toBe(false);
  });

  it("a malformed or foreign line changes nothing (a bucket name can never forge a marker)", () => {
    const st = parseObkStatus(["TUGRA_OBK_STATE exited 0", "TUGRA_OBK BUCKET Bad_Name status=ok", "TUGRA_OBK BUCKET data status=ok src=x", "TUGRA_OBK DONEX", "random", "TUGRA_OBK_STATUS_END"].join("\n"));
    expect(st.buckets).toEqual([]);
    expect(st.done).toBe(false);
  });

  it("a truncated answer is not complete; an unknown state is unknown; helper errors are classified", () => {
    expect(parseObkStatus("TUGRA_OBK_STATE exited 0").complete).toBe(false);
    expect(parseObkStatus("TUGRA_OBK_STATE weird 0\nTUGRA_OBK_STATUS_END").state).toBe("unknown");
    expect(parseObkStatus("TUGRA_OBK_STATE exited 4\nTUGRA_OBK ERR dst-unreachable\nTUGRA_OBK_STATUS_END").error).toBe("dst-unreachable");
    expect(parseObkStatus("TUGRA_OBK_STATE exited 4\nTUGRA_OBK ERR $(evil)\nTUGRA_OBK_STATUS_END").error).toBe("unknown");
    expect(asErrorCode("rm -rf")).toBe("unknown");
    expect(asErrorCode("manifest-missing")).toBe("manifest-missing");
  });

  it("reads a restore result", () => {
    const st = parseObkStatus("TUGRA_OBK_STATE exited 0\nTUGRA_OBK RESTORED data total=5 restored=3 skipped=2 failed=0 bytes=900\nTUGRA_OBK DONE restore\nTUGRA_OBK_STATUS_END");
    expect(st.restore).toEqual({ bucket: "data", total: 5, restored: 3, skipped: 2, failed: 0, bytes: 900 });
    expect(st.done).toBe(true);
  });
});

describe("parseObkStarted / parseObkProbe", () => {
  it("started needs the marker AND the end marker", () => {
    expect(parseObkStarted("TUGRA_OBK_STARTED abcdef012345\nTUGRA_OBK_START_END")).toMatchObject({ started: true, complete: true, error: null });
    expect(parseObkStarted("TUGRA_OBK_ERR run-failed\nTUGRA_OBK_START_END")).toMatchObject({ started: false, error: "run-failed" });
    expect(parseObkStarted("TUGRA_OBK_STARTED nothex\n")).toMatchObject({ started: false, complete: false });
  });

  it("probe: tool, reachability, missing tools and the bucket list (from base64 mc json)", () => {
    const ls = [{ status: "success", type: "folder", key: "data/" }, { status: "success", type: "folder", key: "media/" }, { status: "success", type: "folder", key: "Bad_Name/" }].map((j) => JSON.stringify(j)).join("\n");
    const out = ["TUGRA_OBK_PROBE v1", "TUGRA_OBK_TOOL mc 1 RELEASE.2025-08-13T08-35-41Z", "TUGRA_OBK_TOOLS missing=none", "TUGRA_OBK_REACH src ok", `TUGRA_OBK_OUT ls_src ${b64(ls)}`, "TUGRA_OBK_REACH dst fail", "TUGRA_OBK_PROBE_END"].join("\n");
    const p = parseObkProbe(out);
    expect(p).toMatchObject({ complete: true, noAgentImage: false, hostError: null, reach: { src: true, dst: false }, missingTools: [], buckets: ["data", "media"] });
    expect(p.tool).toEqual({ present: true, version: "RELEASE.2025-08-13T08-35-41Z" });
  });

  it("probe: no agent image, a host error, missing tools, an old agent image without mc", () => {
    expect(parseObkProbe("TUGRA_OBK_ERR no-agent-image")).toMatchObject({ noAgentImage: true, complete: false });
    expect(parseObkProbe("TUGRA_OBK_ERR minio-not-found")).toMatchObject({ hostError: "minio-not-found" });
    expect(parseObkProbe("TUGRA_OBK_TOOLS missing=gpg jq\nTUGRA_OBK_PROBE_END").missingTools).toEqual(["gpg", "jq"]);
    expect(parseObkProbe("TUGRA_OBK_TOOL mc 0 -\nTUGRA_OBK_PROBE_END").tool).toEqual({ present: false, version: null });
    expect(parseObkProbe("TUGRA_OBK_OUT ls_src ###").buckets).toEqual([]);
  });
});
