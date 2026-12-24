import { FsContainerListingSchema } from "./dto";

const base = { name: "f", type: "file" as const, size: 1, mode: "-rw-r--r--", mtime: 1 };

describe("FsContainerListingSchema owner fields", () => {
  it("keeps the owner, uid 0 included", () => {
    const entry = { ...base, perm: "4755", uid: 0, gid: 0, uname: "root", gname: "root" };
    expect(FsContainerListingSchema.parse({ entries: [entry], truncated: false }).entries[0]).toEqual(entry);
  });

  it("accepts an older agent's entry and adds no owner to it", () => {
    expect(FsContainerListingSchema.parse({ entries: [base], truncated: false }).entries[0]).toEqual(base);
  });
});
