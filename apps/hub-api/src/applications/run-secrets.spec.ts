import { mergeRunSecrets, readRunSecrets, recordRunSecrets, rememberedValues, RUN_SECRET_KEEP_MS, RUN_SECRETS_MAX, type RunSecret } from "./run-secrets";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const DAY = 86_400_000;
const at = (d: number) => new Date(T0 + d * DAY);
const sec = (value: string, d: number): RunSecret => ({ value, at: at(d).toISOString() });
const vals = (r: RunSecret[]) => r.map((s) => s.value);

describe("mergeRunSecrets", () => {
  it("keeps the replaced value, and refreshes one that is used again", () => {
    expect(mergeRunSecrets([sec("old-value", 0), sec("same-value", 0)], ["same-value", "new-value"], { startedAt: at(0), liveAt: at(0) }, at(1))).toEqual([sec("same-value", 1), sec("new-value", 1), sec("old-value", 0)]);
  });
  it("never forgets a value the serving container was started with, however long ago", () => {
    expect(vals(mergeRunSecrets([sec("old-value", 0)], ["new-value"], { startedAt: at(0), liveAt: at(0) }, at(900)))).toContain("old-value");
  });
  it("forgets a value only once the run that replaced it has been live for longer than any log store keeps lines", () => {
    const keep = RUN_SECRET_KEEP_MS / DAY;
    const serving = { startedAt: at(10), liveAt: at(10) };
    expect(vals(mergeRunSecrets([sec("old-value", 0)], ["new-value"], serving, at(10 + keep)))).toContain("old-value");
    expect(vals(mergeRunSecrets([sec("old-value", 0)], ["new-value"], serving, at(10 + keep + 1)))).toEqual(["new-value"]);
  });
  it("a value recorded just before the serving run started still counts as the serving run's", () => {
    const serving = { startedAt: at(10), liveAt: at(10) };
    expect(vals(mergeRunSecrets([sec("same-run-value", 10 - 1 / 48)], ["new-value"], serving, at(900)))).toContain("same-run-value");
  });
  it("forgets nothing while the serving run is not known, and drops the oldest above the cap", () => {
    expect(vals(mergeRunSecrets([sec("old-value", 0)], ["new-value"], null, at(900)))).toEqual(["new-value", "old-value"]);
    const many = Array.from({ length: RUN_SECRETS_MAX }, (_, i) => sec(`value-${i}`, i / 100));
    const out = vals(mergeRunSecrets(many, ["new-value"], null, at(900)));
    expect(out).toHaveLength(RUN_SECRETS_MAX);
    expect(out[0]).toBe("new-value");
    expect(out).not.toContain("value-0");
    expect(out).toContain("value-1");
  });
});

const APP = { id: "a1", servingDeploymentId: "d1" };

describe("recordRunSecrets / readRunSecrets", () => {
  const cipher = { encrypt: (s: string) => `enc:${Buffer.from(s).toString("base64")}`, decrypt: (s: string) => Buffer.from(s.slice(4), "base64").toString() };
  const db = () => {
    let row: { valuesEnc: string } | null = null;
    return {
      stored: () => row,
      appRunSecrets: {
        findUnique: jest.fn(async () => row),
        upsert: jest.fn(async (a: { update: { valuesEnc: string } }) => (row = { valuesEnc: a.update.valuesEnc })),
      },
      deployment: { findUnique: jest.fn(async () => ({ createdAt: at(0), startedAt: null, liveAt: null })) },
    };
  };

  it("keeps a short or all-digit value that is a secret for certain", async () => {
    const d = db();
    await recordRunSecrets(d as never, cipher, APP, ["3000", "first-secret"], ["40718263", "true"], at(0));
    expect(vals(await readRunSecrets(d as never, cipher, "a1"))).toEqual(["first-secret", "40718263"]);
  });

  it("stores only what the mask would hide, encrypted, and adds the next run to it", async () => {
    const d = db();
    await recordRunSecrets(d as never, cipher, APP, ["first-secret", "3000", null, "production"], [], at(0));
    expect(d.stored()!.valuesEnc).not.toContain("first-secret");
    await recordRunSecrets(d as never, cipher, APP, ["second-secret"], [], at(1));
    expect(vals(await readRunSecrets(d as never, cipher, "a1"))).toEqual(["second-secret", "first-secret"]);
    expect(d.appRunSecrets.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ where: { appId: "a1" }, create: expect.objectContaining({ appId: "a1" }) }));
  });
  it("a serving deployment without start and live times (an older row) is dated by its creation", async () => {
    const d = db();
    await recordRunSecrets(d as never, cipher, APP, ["first-secret"], [], at(-5));
    await recordRunSecrets(d as never, cipher, APP, ["second-secret"], [], at(100)); // created at day 0, long live: what ran before it is forgotten
    expect(vals(await readRunSecrets(d as never, cipher, "a1"))).toEqual(["second-secret"]);
  });
  it("writes nothing for an app without secrets, and an unreadable row throws", async () => {
    const d = db();
    await recordRunSecrets(d as never, cipher, APP, ["3000"], [], at(0));
    expect(d.appRunSecrets.upsert).not.toHaveBeenCalled();
    d.appRunSecrets.findUnique.mockResolvedValue({ valuesEnc: "enc:bm90IGpzb24=" });
    await expect(readRunSecrets(d as never, cipher, "a1")).rejects.toThrow();
  });
});

describe("rememberedValues", () => {
  it("hides a remembered value whatever it looks like, and the password inside a remembered address", () => {
    const at = "2026-12-26T00:00:00.000Z";
    const values = rememberedValues([{ value: "40718263", at }, { value: "postgres://app:s3cretpw@db/x", at }]);
    expect(values).toEqual(expect.arrayContaining(["40718263", "postgres://app:s3cretpw@db/x", "s3cretpw"]));
    expect(rememberedValues([])).toEqual([]);
  });
});
