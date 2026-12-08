import { AGENT_CUT_MARK, parseSize, resolveRunSize, whySizeMissing } from "./backup-size";
import { LOCAL_DEST } from "./destination";

describe("reading a backup's size from a run's output", () => {
  it("takes the LAST size line", () => {
    expect(parseSize("TUGRA_BACKUP_SIZE=10\nstuff\nTUGRA_BACKUP_SIZE=2500\n")).toBe(2500n);
    expect(parseSize("TUGRA_BACKUP_SIZE 10\r\nTUGRA_BACKUP_SIZE=7\r\n")).toBe(7n);
  });
  it("reads the line even when what came before has no newline (a progress meter's last redraw)", () => {
    expect(parseSize("1.20 GiB / ?  7 MiB/s\r\nTUGRA_BACKUP_SIZE=99\n")).toBe(99n);
  });
  it("an `unreadable` line is no size, and so is the last marker when it says so", () => {
    expect(parseSize("TUGRA_BACKUP_SIZE=5\nTUGRA_BACKUP_SIZE=unreadable\n")).toBeNull();
    expect(whySizeMissing("TUGRA_BACKUP_SIZE=unreadable\n")).toBe("unreadable");
  });
  it("older output shapes still read: mc stat's JSON, a bare number", () => {
    expect(parseSize('{"status":"success","size":529}')).toBe(529n);
    expect(parseSize("1048576")).toBe(1048576n);
  });
  it("never guesses from an output the agent cut", () => {
    expect(parseSize(`{"size": 5}\nchatter ${AGENT_CUT_MARK}`)).toBeNull();
    expect(parseSize(`x 77\n${AGENT_CUT_MARK}`)).toBeNull();
    expect(whySizeMissing(`x\n${AGENT_CUT_MARK}`)).toBe("output_cut");
    expect(whySizeMissing("nothing")).toBe("not_reported");
  });
});

describe("resolveRunSize", () => {
  const measure = (run: (s: string) => Promise<{ exitCode: number; output: string }>) => ({ nsId: "db1/base", filename: "f.gz", dest: LOCAL_DEST, run });

  it("uses the run's own size and measures nothing", async () => {
    const run = jest.fn();
    await expect(resolveRunSize("TUGRA_BACKUP_SIZE=42\n", measure(run))).resolves.toEqual({ sizeBytes: 42n, sizeNote: null });
    expect(run).not.toHaveBeenCalled();
  });
  it("measures the stored object again when the run's output was cut", async () => {
    const run = jest.fn().mockResolvedValue({ exitCode: 0, output: "\nTUGRA_BACKUP_SIZE=2147483648\n" });
    await expect(resolveRunSize(`noise ${AGENT_CUT_MARK}`, measure(run))).resolves.toEqual({ sizeBytes: 2147483648n, sizeNote: null });
    expect(run.mock.calls[0][0]).toContain("/etc/tugra/backups/db1/base/f.gz");
  });
  it.each([
    ["the second look fails", () => Promise.resolve({ exitCode: 1, output: "" })],
    ["the second look cannot be sent", () => Promise.reject(new Error("agent offline"))],
    ["the second look finds nothing readable", () => Promise.resolve({ exitCode: 0, output: "TUGRA_BACKUP_SIZE=unreadable" })],
  ])("records WHY there is no size when %s", async (_n, impl) => {
    const cut = await resolveRunSize(`noise ${AGENT_CUT_MARK}`, measure(jest.fn(impl)));
    expect(cut).toEqual({ sizeBytes: null, sizeNote: "output_cut" });
    const silent = await resolveRunSize("done", measure(jest.fn(impl)));
    expect(silent).toEqual({ sizeBytes: null, sizeNote: "not_reported" });
    const unread = await resolveRunSize("TUGRA_BACKUP_SIZE=unreadable", measure(jest.fn(impl)));
    expect(unread).toEqual({ sizeBytes: null, sizeNote: "unreadable" });
  });
});
