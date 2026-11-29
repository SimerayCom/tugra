import { buildDeployLogScript, DLOG, parseDeployLogs } from "./coolify-deploy-logs";
import { coolifyDeployLogText, DEPLOY_LOG_KEEP_CHARS, parseCoolifyDeployments } from "../importer/sources/coolify-map";

describe("Coolify's build logs, for a move that keeps the deployment history", () => {
  it("reads only the named deployments, read-only, and never puts anything but a plain id in the SQL", () => {
    const s = buildDeployLogScript(["dep-a", "x'; drop table users; --", "dep-b"]);
    expect(s).toContain("array['dep-a','dep-b']::text[]");
    expect(s).not.toContain("drop table");
    expect(s).toContain("default_transaction_read_only=on");
    expect(s).toContain("read only;");
    expect(buildDeployLogScript([])).toBe(`echo ${DLOG.done}`);
  });

  it("parses each log from its base64 line; a too-large one is named; a cut answer is no answer", () => {
    const raw = JSON.stringify([{ output: "TUGRA_DLOG_DONE inside a log", hidden: false }]);
    const out = `${DLOG.row}dep-a ${Buffer.from(raw).toString("base64")}\n${DLOG.big}dep-b\n${DLOG.row}dep-x ${Buffer.from("[]").toString("base64")}\n${DLOG.done}\n`;
    const r = parseDeployLogs(out, ["dep-a", "dep-b"]);
    expect([...r.logs.entries()]).toEqual([["dep-a", raw]]);
    expect(r.tooLarge).toEqual(["dep-b"]);
    expect(() => parseDeployLogs(`${DLOG.row}dep-a e30=`, ["dep-a"])).toThrow();
    expect(() => parseDeployLogs(`${DLOG.fail}\n${DLOG.done}`, ["dep-a"])).toThrow();
  });

  it("keeps the lines Coolify shows, in order, without its hidden ones; the newest part of a long log", () => {
    const raw = JSON.stringify([
      { output: "second", hidden: false, order: 2 },
      { output: "docker run -e SECRET=x helper", hidden: true, order: 1 },
      { output: "first\u0000", hidden: false, order: 0 },
    ]);
    expect(coolifyDeployLogText(raw)).toEqual({ text: "first\nsecond", cut: false });
    const long = coolifyDeployLogText([{ output: "a".repeat(DEPLOY_LOG_KEEP_CHARS + 10) }]);
    expect(long?.cut).toBe(true);
    expect(long?.text.length).toBe(DEPLOY_LOG_KEEP_CHARS);
    expect(coolifyDeployLogText("not json")).toBeUndefined();
  });

  it("the API answer carries the log for a token that may see it, and says when it was left out", () => {
    const at = "2026-10-01T10:00:00.000Z";
    const [withLog, without] = parseCoolifyDeployments({
      deployments: [
        { deployment_uuid: "d1", status: "finished", created_at: at, logs: JSON.stringify([{ output: "built", hidden: false }]) },
        { deployment_uuid: "d2", status: "finished", created_at: at },
      ],
    });
    expect(withLog).toMatchObject({ ref: "d1", log: "built" });
    expect(withLog.logMissing).toBeUndefined();
    expect(without).toMatchObject({ ref: "d2", logMissing: "no_consent" });
    expect(without.log).toBeUndefined();
  });
});
