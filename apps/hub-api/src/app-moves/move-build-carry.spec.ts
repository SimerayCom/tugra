import { execFileSync } from "node:child_process";
import { describeBuildFailure } from "./build-failure";
import {
  SMALL_BUILD_HOST_BYTES,
  adoptCarriedScript,
  adoptStagedScript,
  builtImageIdScript,
  carryRefFor,
  dropSourceBuildScript,
  moveBuildHost,
  parseBuiltImageId,
  tagForCarryScript,
} from "./move-build-carry";
import { stagedPrebuildVersion } from "../applications/move-build";

const GB = 1024 ** 3;
const app = { id: "cmx0mjn8b0ekvq701vic02ysr" };
const ID = `sha256:${"ab12cd34ef56".padEnd(64, "0")}`;
const bashOk = (script: string) => execFileSync("bash", ["-n", "-c", script]); // syntax only

describe("where a move builds the app's image", () => {
  it("builds on the target by default, on the source when the target is small and the source is bigger", () => {
    expect(moveBuildHost(16 * GB, 8 * GB)).toBe("target");
    expect(moveBuildHost(16 * GB, 3.8 * GB)).toBe("source"); // the İşBul case: a 4 GB heap build on a 3.8 GB box
    expect(moveBuildHost(BigInt(16 * GB), BigInt(4 * GB))).toBe("source");
    expect(moveBuildHost(2 * GB, 3 * GB)).toBe("target"); // the source is no better
    expect(moveBuildHost(null, 2 * GB)).toBe("target"); // unknown memory keeps today's choice
    expect(moveBuildHost(16 * GB, undefined)).toBe("target");
    expect(moveBuildHost(16 * GB, SMALL_BUILD_HOST_BYTES)).toBe("target");
  });
});

describe("carrying an image built on the source", () => {
  it("reads the built image's id and tags it under a Tugra-owned exact ref that names the id", () => {
    expect(builtImageIdScript(app, "mvabc")).toContain("docker image inspect -f '{{.Id}}' 'tugra_cmx0mjn8b0ekvq701vic02ysr:mvabc'");
    expect(parseBuiltImageId(`noise\nTUGRA_BUILT_ID ${ID}\n`)).toBe(ID);
    expect(parseBuiltImageId("TUGRA_BUILT_ID sha256:short")).toBeNull();
    const ref = carryRefFor(app, ID);
    expect(ref).toBe("localhost/tugra-exact/app-cmx0mjn8b0ekvq701vic02ysr:ab12cd34ef56");
    expect(carryRefFor(app, "not-an-id")).toBeNull();
    for (const s of [builtImageIdScript(app, "mvabc"), tagForCarryScript(app, "mvabc", ref!), adoptCarriedScript(app, "mvabc", ref!), dropSourceBuildScript(app, "mvabc", ref), adoptStagedScript(app, "pre0123456789ab", "mvabc")]) bashOk(s);
    expect(adoptCarriedScript(app, "mvabc", ref!)).toContain(`docker tag '${ref}' 'tugra_cmx0mjn8b0ekvq701vic02ysr:mvabc'`);
    expect(dropSourceBuildScript(app, "mvabc", null)).toBe("docker rmi 'tugra_cmx0mjn8b0ekvq701vic02ysr:mvabc' >/dev/null 2>&1 || true");
  });

  it("an app move takes over a project move's build only for the same commit", () => {
    expect(stagedPrebuildVersion("8845F971B7D7aaaa")).toBe("pre8845f971b7d7");
    expect(stagedPrebuildVersion("8845f97")).toBeNull(); // too short to key an image on
    expect(stagedPrebuildVersion("zz45f971b7d7")).toBeNull();
    const s = adoptStagedScript(app, "pre8845f971b7d7", "mvxyz");
    expect(s).toContain("docker image inspect 'tugra_cmx0mjn8b0ekvq701vic02ysr:pre8845f971b7d7'");
    expect(s).toContain("echo TUGRA_STAGED_OK");
  });
});

describe("a failed build says why", () => {
  const NONCE = "0123456789abcdef0123456789abcdef";
  const noisy = 'ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  @isbulkibris/api@0.1.0 build: `nest build`\nCommand failed with signal "SIGKILL"\nKilled\n';
  it("names the memory kill only when the build host reported it with the build's own nonce, with the server and its memory", () => {
    const where = { serverName: "Olgu - Ömer Ortak Server", memBytes: BigInt(Math.round(3.8 * GB)) };
    const cause = describeBuildFailure(`${noisy}TUGRA_FAILURE=build_oom:${NONCE}\n`, where, NONCE);
    expect(cause).toMatch(/^the build ran out of memory on Olgu - Ömer Ortak Server \(3\.8 GB RAM\) \| /);
    const evidence = describeBuildFailure(`${noisy}TUGRA_EVIDENCE=oom_kill:${NONCE}\n`, where, NONCE);
    expect(evidence).toMatch(/^a process was killed for memory during the build on Olgu - Ömer Ortak Server \(3\.8 GB RAM\) \| /);
  });
  it("does not take a SIGKILL or a `Killed` line, or a marker without the nonce, for an out-of-memory build", () => {
    expect(describeBuildFailure(noisy)).not.toMatch(/memory/);
    expect(describeBuildFailure(`${noisy}TUGRA_FAILURE=build_oom\n`, undefined, NONCE)).not.toMatch(/memory/);
    expect(describeBuildFailure(`${noisy}TUGRA_FAILURE=build_oom:${"1".repeat(32)}\n`, undefined, NONCE)).not.toMatch(/memory/);
    expect(describeBuildFailure("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n", undefined, NONCE)).not.toMatch(/^the build ran out of memory/);
  });
  it("keeps only the last lines, credentials scrubbed, for any other failure", () => {
    const out = `${"line\n".repeat(40)}remote: https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git\nerror: build failed`;
    const d = describeBuildFailure(out);
    expect(d).not.toContain("ghs_abcdefghijklmnopqrstuvwxyz0123");
    expect(d).toContain("error: build failed");
    expect(d.length).toBeLessThanOrEqual(300);
  });
});
