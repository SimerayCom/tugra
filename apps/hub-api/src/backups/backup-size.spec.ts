import { AGENT_CUT_MARK, parseSize, resolveRunSize, whySizeMissing } from "./backup-size";
import { LOCAL_DEST } from "./destination";

const N = "0123456789abcdef01234567";

describe("reading a backup's size from a run's output", () => {
  it("takes the LAST size record of its own nonce", () => {
    expect(parseSize(`TUGRA_BACKUP_SIZE.${N}=10\nstuff\nTUGRA_BACKUP_SIZE.${N}=2500\n`, N)).toBe(2500n);
    expect(parseSize(`TUGRA_BACKUP_SIZE.${N}=10\r\nTUGRA_BACKUP_SIZE.${N}=7\r\n`, N)).toBe(7n);
  });
  it("reads the record even when what came before has no newline (a progress meter's last redraw)", () => {
    expect(parseSize(`1.20 GiB / ?  7 MiB/s\r\nTUGRA_BACKUP_SIZE.${N}=99\n`, N)).toBe(99n);
  });
  it("with a nonce, nothing else is a size: another nonce, the plain marker, mc's JSON, a trailing number", () => {
    expect(parseSize(`TUGRA_BACKUP_SIZE.${"a".repeat(24)}=5\n`, N)).toBeNull();
    expect(parseSize("TUGRA_BACKUP_SIZE=5\n", N)).toBeNull();
    expect(parseSize('{"status":"success","size":529}', N)).toBeNull();
    expect(parseSize("1048576", N)).toBeNull();
  });
  it("an `unreadable` record is no size, and so is a last record that says so", () => {
    expect(parseSize(`TUGRA_BACKUP_SIZE.${N}=5\nTUGRA_BACKUP_SIZE.${N}=unreadable\n`, N)).toBeNull();
    expect(whySizeMissing(`TUGRA_BACKUP_SIZE.${N}=unreadable\n`, N)).toBe("unreadable");
  });
  it("without a nonce (older callers) the older output shapes still read: the plain marker, mc stat's JSON, a bare number", () => {
    expect(parseSize("TUGRA_BACKUP_SIZE=5\nTUGRA_BACKUP_SIZE 7\n")).toBe(7n);
    expect(parseSize('{"status":"success","size":529}')).toBe(529n);
    expect(parseSize("1048576")).toBe(1048576n);
  });
  it("never reads a size from an output the agent cut, whatever record it holds", () => {
    expect(parseSize(`TUGRA_BACKUP_SIZE.${N}=5\nchatter ${AGENT_CUT_MARK}`, N)).toBeNull();
    expect(parseSize(`{"size": 5}\nchatter ${AGENT_CUT_MARK}`)).toBeNull();
    expect(parseSize(`x 77\n${AGENT_CUT_MARK}`)).toBeNull();
    expect(whySizeMissing(`x\n${AGENT_CUT_MARK}`, N)).toBe("output_cut");
    expect(whySizeMissing("nothing", N)).toBe("not_reported");
  });
});

describe("resolveRunSize", () => {
  const measure = (run: (s: string) => Promise<{ exitCode: number; output: string }>, extra: { cluster?: boolean } = {}) => ({ nsId: "db1/base", filename: "f.gz", dest: LOCAL_DEST, nonce: N, cluster: extra.cluster ?? false, run });
  /** A fake agent: answers a size script with a record carrying whatever nonce that script asked for. */
  const answers = (bytes: string) => jest.fn(async (script: string) => ({ exitCode: 0, output: `\nTUGRA_BACKUP_SIZE.${/TUGRA_BACKUP_SIZE\.([0-9a-f]+)=/.exec(script)![1]}=${bytes}\n` }));

  it("uses the run's own size and measures nothing", async () => {
    const run = jest.fn();
    await expect(resolveRunSize(`TUGRA_BACKUP_SIZE.${N}=42\n`, measure(run))).resolves.toEqual({ sizeBytes: 42n, sizeNote: null });
    expect(run).not.toHaveBeenCalled();
  });
  it("measures the stored object again when the run's output was cut, even when it holds a record", async () => {
    const run = answers("2147483648");
    await expect(resolveRunSize(`TUGRA_BACKUP_SIZE.${N}=5\nnoise ${AGENT_CUT_MARK}`, measure(run))).resolves.toEqual({ sizeBytes: 2147483648n, sizeNote: null });
    expect(run.mock.calls[0][0]).toContain("/etc/tugra/backups/db1/base/f.gz");
  });
  it("measures with the mode of the first measurement: sidecars (`<file>.d/`) only for a Postgres logical cluster", async () => {
    const one = answers("1");
    await resolveRunSize(`noise ${AGENT_CUT_MARK}`, measure(one, { cluster: false }));
    expect(one.mock.calls[0][0]).not.toContain("f.gz.d");
    const many = answers("1");
    await resolveRunSize(`noise ${AGENT_CUT_MARK}`, measure(many, { cluster: true }));
    expect(many.mock.calls[0][0]).toContain("f.gz.d");
  });
  it("a second look answers only to ITS nonce", async () => {
    const forged = jest.fn().mockResolvedValue({ exitCode: 0, output: `\nTUGRA_BACKUP_SIZE.${N}=999\nTUGRA_BACKUP_SIZE=999\n` });
    await expect(resolveRunSize(`noise ${AGENT_CUT_MARK}`, measure(forged))).resolves.toEqual({ sizeBytes: null, sizeNote: "output_cut" });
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
    const unread = await resolveRunSize(`TUGRA_BACKUP_SIZE.${N}=unreadable`, measure(jest.fn(impl)));
    expect(unread).toEqual({ sizeBytes: null, sizeNote: "unreadable" });
  });
});
