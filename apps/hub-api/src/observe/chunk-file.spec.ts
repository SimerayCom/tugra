import { pack, unpack } from "./chunk-file";

describe("a stored telemetry file", () => {
  it("comes back as it was, plain and encrypted", async () => {
    const lines = ['{"a":1}', '{"b":"ş"}'];
    expect(await unpack(await pack(lines, null), null)).toEqual(lines);
    const sealed = await pack(lines, "key");
    expect(await unpack(sealed, "key")).toEqual(lines);
    expect((await pack(lines, "key")).equals(sealed)).toBe(false);
  });

  it("does not open with another key, without one, or after a change", async () => {
    const sealed = await pack(["x"], "key");
    await expect(unpack(sealed, "other")).rejects.toThrow();
    await expect(unpack(sealed, null)).rejects.toThrow("no key");
    sealed[20]! ^= 1;
    await expect(unpack(sealed, "key")).rejects.toThrow();
  });
});
