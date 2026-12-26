import { describe, it, expect } from "vitest";
import { collapseCarriageReturns, summarizeDeployLog, logLineLevel } from "./log-lines";

describe("logLineLevel", () => {
  it("flags structured error markers", () => {
    expect(logLineLevel("[ERROR] connection refused")).toBe("error");
    expect(logLineLevel("error: something broke")).toBe("error");
    expect(logLineLevel('{"level":"error","msg":"boom"}')).toBe("error");
    expect(logLineLevel("level=fatal reason=oom")).toBe("error");
    expect(logLineLevel("PANIC: goroutine stack exceeds")).toBe("error");
  });

  it("flags structured warning markers", () => {
    expect(logLineLevel("[WARN] disk almost full")).toBe("warn");
    expect(logLineLevel("warning: deprecated flag")).toBe("warn");
    expect(logLineLevel('level="warn" msg="retry"')).toBe("warn");
  });

  it("does NOT tint ordinary prose that merely mentions a level word", () => {
    expect(logLineLevel("no errors found, all good")).toBeNull();
    expect(logLineLevel("the user warned the system earlier")).toBeNull();
    expect(logLineLevel("Listening on :3000")).toBeNull();
  });

  it("prefers error over warn when both could match", () => {
    expect(logLineLevel("[ERROR] warning signs ignored")).toBe("error");
  });
});

describe("collapseCarriageReturns", () => {
  it("returns input unchanged when there is no carriage return", () => {
    const s = "line one\nline two\n";
    expect(collapseCarriageReturns(s)).toBe(s);
  });

  it("keeps only the final frame of a \\r-overwritten progress line", () => {
    const git = "Receiving objects:  10% (1/10)\rReceiving objects: 100% (10/10), done.";
    expect(collapseCarriageReturns(git)).toBe("Receiving objects: 100% (10/10), done.");
  });

  it("collapses a multi-frame pull line to its last state", () => {
    const pull = "abc Downloading [=>   ] 9MB\rabc Downloading [==> ] 22MB\rabc Download complete";
    expect(collapseCarriageReturns(pull)).toBe("abc Download complete");
  });

  it("collapses each line independently", () => {
    const s = "a1\ra2\nb1\rb2\nc";
    expect(collapseCarriageReturns(s)).toBe("a2\nb2\nc");
  });

  it("treats a trailing \\r as a CRLF line ending, not an overwrite-to-empty", () => {
    expect(collapseCarriageReturns("foo\r\nbar\r\n")).toBe("foo\nbar\n");
    expect(collapseCarriageReturns("a\rb\r\n")).toBe("b\n"); // interior overwrite + CRLF ending
  });
});

describe("summarizeDeployLog", () => {
  it("lifts the rollout state and strips control lines from an image-pull log", () => {
    const raw = [
      "docker.io/library/nginx:alpine",
      "TUGRA_DIGEST=nginx@sha256:a3554c0d0b48177b1413c26e01f695334428020d9df01243fbae3e11cfd17417",
      "05c9649fc4c3ad98f0781d55e03a19de525cd578103953535e567829dfed5fe6",
      "TUGRA_ROLLOUT: healthy",
    ].join("\n");
    const s = summarizeDeployLog(raw);
    expect(s.rollout).toBe("healthy");
    expect(s.stripped).toBe(true);
    expect(s.body).toBe("docker.io/library/nginx:alpine"); // only the human-meaningful line survives
    expect(s.body).not.toMatch(/TUGRA_|[0-9a-f]{64}/);
  });

  it("strips the step, cause and measurement markers, and leaves a build's own words alone", () => {
    const n = "0123456789abcdef0123456789abcdef";
    const raw = [`TUGRA_STEP=build:${n}:1766780000.123456`, `TUGRA_STAGE=soak:${n}:1766780000`, "compiling", "TUGRA_IMAGE_BYTES=5", "TUGRA_IMAGE_CONTENT_BYTES=3", "TUGRA_IMAGE_ENGINE=29.1.3/containerd", `TUGRA_BUILD_PEAK=${n}:123`, `TUGRA_FAILURE=port_problem:${n}`, `TUGRA_EVIDENCE=missing_env:${n}`, `TUGRA_USED_IMAGE=${n}:private:ghcr.io/acme/base`, "see TUGRA_STEP=build in the docs"].join("\n");
    expect(summarizeDeployLog(raw).body).toBe("compiling\nsee TUGRA_STEP=build in the docs");
  });

  it("keeps real build output and reports no rollout when there is no marker", () => {
    const raw = "Step 1/3 : FROM node:20\nStep 2/3 : RUN npm ci\nSuccessfully built myapp";
    const s = summarizeDeployLog(raw);
    expect(s.rollout).toBeNull();
    expect(s.stripped).toBe(false);
    expect(s.body).toBe(raw);
  });

  it("captures a non-healthy rollout state", () => {
    const s = summarizeDeployLog("boom\nTUGRA_ROLLOUT: rolled_back");
    expect(s.rollout).toBe("rolled_back");
    expect(s.body).toBe("boom");
  });

  it("returns an empty body (still stripped) when the log is only control lines", () => {
    const s = summarizeDeployLog("TUGRA_DIGEST=x@sha256:1\nTUGRA_ROLLOUT: healthy");
    expect(s.body).toBe("");
    expect(s.stripped).toBe(true);
    expect(s.rollout).toBe("healthy");
  });

  it("does not strip a hex-looking token that is not a lone 64-char line", () => {
    const raw = "built image abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 ok";
    const s = summarizeDeployLog(raw);
    expect(s.body).toBe(raw); // 64-hex only stripped when it is the WHOLE line
    expect(s.stripped).toBe(false);
  });

  it("strips the git commit markers (shown separately as the commit stat)", () => {
    const raw = [
      "Cloning into '/etc/tugra/builds/app1'...",
      "TUGRA_COMMIT=0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d",
      "TUGRA_COMMIT_MSG_B64=Zml4OiBib290",
      "Successfully built myapp",
    ].join("\n");
    const s = summarizeDeployLog(raw);
    expect(s.stripped).toBe(true);
    expect(s.body).toBe("Cloning into '/etc/tugra/builds/app1'...\nSuccessfully built myapp");
    expect(s.body).not.toMatch(/TUGRA_COMMIT/);
  });
});
