import { INTERRUPTED_DEPLOY_NOTE } from "./deployment-reconcile.service";
import { explainFailure, lineNumbers, rollbackChoice, servingNow, type RollbackRow, type ServingFacts } from "./deployment-failure";

const explain = (failureReason: string | null, failureEvidence: string | null, log: string) => explainFailure({ failureReason, failureEvidence }, log, (i) => i + 1);

describe("explainFailure", () => {
  it("quotes the failed step's last lines and the builder's verdict for a failed build", () => {
    const log = ["#9 [4/4] RUN npm run build", "#9 1.2 building", "#9 ERROR: process x did not complete", "------", " > [4/4] RUN npm run build:", "1.2 building", "3.4 src/a.ts(3,1): error TS2304: Cannot find name 'x'.", "------", "Dockerfile:4", "ERROR: failed to solve: process x did not complete successfully: exit code: 1", "TUGRA_X=1"].join("\n");
    const r = explain("build_failed", null, log);
    expect(r).toMatchObject({ code: "build_failed", certain: true });
    expect(r.excerpt).toEqual([
      { line: 6, text: "1.2 building" },
      { line: 7, text: "3.4 src/a.ts(3,1): error TS2304: Cannot find name 'x'." },
      { line: 10, text: "ERROR: failed to solve: process x did not complete successfully: exit code: 1" },
    ]);
  });

  it("names what was not found, the port case and the variable", () => {
    expect(explain("source_not_found", null, "Cloning\nfatal: Remote branch nope not found in upstream origin")).toMatchObject({ detail: "branch", excerpt: [{ line: 2 }] });
    expect(explain("port_problem", null, "TUGRA: nothing in the new version listens on port 3000; it listens on: 8080").detail).toBe("port_other");
    expect(explain("port_problem", null, "TUGRA: the new version listens on port 3000 only inside its own container (127.0.0.1); it has to listen on 0.0.0.0").detail).toBe("port_local");
    expect(explain("app_exited", "missing_env", "app | Error: SESSION_SECRET is required\nTUGRA: the new version stopped after it started (exit code 1)")).toMatchObject({ code: "missing_env", certain: false, variable: "SESSION_SECRET", excerpt: [{ text: "Error: SESSION_SECRET is required" }] });
  });

  it("quotes the measured line of a build that ran out of memory, not the exit code after it", () => {
    const log = "#9 12.1 Killed\nTUGRA: the build ran out of memory (peak 1.9 GB of 2 GB); move the build to a build server or free memory\nERROR: failed to solve: process x did not complete successfully: exit code: 137";
    expect(explain("build_oom", null, log).excerpt).toEqual([{ line: 2, text: expect.stringContaining("(peak 1.9 GB of 2 GB)") }]);
  });

  it("says how an interrupted deploy was lost, when that is known", () => {
    expect(explain("interrupted", null, `${INTERRUPTED_DEPLOY_NOTE}\nthe agent restarted while the deploy command was running`).excerpt).toEqual([{ line: 2, text: "the agent restarted while the deploy command was running" }]);
    expect(explain("interrupted", null, INTERRUPTED_DEPLOY_NOTE).excerpt).toEqual([]);
  });

  it("puts the app's own last words before the sentence that it stopped", () => {
    expect(explain("app_exited", null, "TUGRA: the last lines of the new version's own log:\napp | loading\napp | boom\nTUGRA: the new version stopped after it started (exit code 3)").excerpt.map((e) => e.text)).toEqual(["loading", "boom", "TUGRA: the new version stopped after it started (exit code 3)"]);
  });

  it("an unknown cause has no name, only the last error lines; at most three, no colours, no markers, none endless", () => {
    const r = explain(null, null, `ok\n\u001b[31merror: one\u001b[0m\nerror: two\nerror: three\nerror: ${"x".repeat(900)}\nTUGRA_ROLLOUT: failed\nbye`);
    expect(r).toMatchObject({ code: null, certain: false, detail: null, variable: null });
    expect(r.excerpt).toHaveLength(3);
    expect(r.excerpt[0]).toEqual({ line: 3, text: "error: two" });
    expect(r.excerpt[2].text.length).toBeLessThanOrEqual(301);
    expect(explain(null, null, "").excerpt).toEqual([]);
    expect(explain("from_a_newer_hub", null, "x").code).toBeNull();
  });

  it("gives no line number when masking changed the number of lines", () => {
    expect(explainFailure({ failureReason: null, failureEvidence: null }, "error: x", () => null).excerpt).toEqual([{ line: null, text: "error: x" }]);
  });
});

describe("lineNumbers", () => {
  it("knows a line's number in the stored log also after the half line at the cut was taken out", () => {
    const raw = "one\nhalf of a li\n…(truncated)\nlate error";
    const at = lineNumbers(raw, "one\n…(truncated)\nlate error");
    expect([at(0), at(1), at(2)]).toEqual([1, 3, 4]);
    expect(lineNumbers("a\nb", "a\nb")(1)).toBe(2);
    expect(lineNumbers("k1\nk2\nk3\nx", "••••\nx")(1)).toBeNull();
    expect(lineNumbers("k1\nk2\nx\nh\n…(truncated)\ny", "••••\nx\n…(truncated)\ny")(0)).toBeNull();
  });
});

describe("servingNow", () => {
  const T = Date.parse("2026-12-26T10:00:00Z");
  const at = (min: number) => new Date(T + min * 60_000);
  const facts = (over: Partial<ServingFacts> = {}, deploy: Partial<ServingFacts["deploy"]> = {}): ServingFacts => ({
    deploy: { kind: "DEPLOY", exitCode: 1, startedAt: at(0), createdAt: at(0), finishedAt: at(2), rollout: null, ...deploy },
    containers: [{ status: "running", startedAt: at(-60), updatedAt: at(3) }],
    polledSince: true,
    newer: false,
    earlier: true,
    online: true,
    ...over,
  });
  const now = at(4).getTime();
  it("the previous version, only when the running container is older than the deploy or the script put it back", () => {
    expect(servingNow(facts(), now)).toBe("previous");
    const restarted = [{ status: "running", startedAt: at(1), updatedAt: at(3) }];
    expect(servingNow(facts({ containers: restarted }), now)).toBe("running");
    expect(servingNow(facts({ containers: restarted }, { kind: "AUTO_ROLLBACK" }), now)).toBe("previous");
    expect(servingNow(facts({ containers: restarted }, { rollout: "soak_failed_no_prev" }), now)).toBe("this");
    expect(servingNow(facts({ containers: restarted, newer: true }), now)).toBe("newer");
    // the database of a stack was not touched, its web service is down: not "the previous version runs"
    const half = [{ status: "running", startedAt: at(-60), updatedAt: at(3) }, { status: "restarting", startedAt: at(1), updatedAt: at(3) }];
    expect(servingNow(facts({ containers: half }), now)).toBe("running");
  });
  it("down only when the poll has looked since", () => {
    expect(servingNow(facts({ containers: [{ status: "exited", startedAt: at(1), updatedAt: at(3) }] }), now)).toBe("down");
    expect(servingNow(facts({ containers: [] }), now)).toBe("down");
    expect(servingNow(facts({ containers: [], earlier: false }), now)).toBe("none");
    expect(servingNow(facts({ containers: [], polledSince: false }), now)).toBe("unknown");
    expect(servingNow(facts({ containers: [{ status: "running", startedAt: at(-60), updatedAt: at(1) }] }), now)).toBe("unknown");
    expect(servingNow(facts(), at(60).getTime())).toBe("unknown");
  });
  it("says that the server is offline only when nothing else is known", () => {
    expect(servingNow(facts({ online: false }), at(60).getTime())).toBe("offline");
    expect(servingNow(facts({ online: false, containers: [], polledSince: false }), now)).toBe("offline");
    expect(servingNow(facts({ online: false }), now)).toBe("previous"); // looked at a minute ago
    expect(servingNow(facts({ online: false, containers: [] }, { kind: "AUTO_ROLLBACK" }), at(60).getTime())).toBe("down"); // looked at since the deploy
  });
});

describe("rollbackChoice", () => {
  const row = (over: Partial<RollbackRow> = {}): RollbackRow => ({ id: "d1", status: "SUCCESS", commitSha: "abc", createdAt: new Date(0), imageTag: "t", registryImage: null, imageDigest: null, runServerId: null, configSnapshot: null, ...over });
  const app = { isCompose: false, serverId: "s1", hasRegistry: false };
  it("offers the newest version that can be put back, else says why not", () => {
    expect(rollbackChoice([row({ imageTag: null }), row({ id: "d0" })], "down", app).rollback?.id).toBe("d0");
    expect(rollbackChoice([row()], "previous", app)).toEqual({ rollback: null, noRollback: "serving" });
    expect(rollbackChoice([], "down", app).noRollback).toBe("no_earlier");
    expect(rollbackChoice([row({ imageTag: null })], "down", app).noRollback).toBe("image_gone");
    expect(rollbackChoice([row({ runServerId: "s0" })], "down", app).noRollback).toBe("other_server");
    expect(rollbackChoice([row({ imageTag: null, registryImage: "r/a:1" })], "down", app).noRollback).toBe("image_gone");
    expect(rollbackChoice([row({ imageTag: null, registryImage: "r/a:1" })], "down", { ...app, hasRegistry: true }).rollback?.id).toBe("d1");
  });
});
