import { SetReadOnlyRootfsSchema } from "../applications/dto";
import { buildRunScript, readOnlyRootfsArgs } from "./deploy-script";

describe("read-only root file system", () => {
  it("off: no flags at all (the run line is unchanged)", () => {
    expect(readOnlyRootfsArgs({ readOnlyRootfs: false, writablePaths: ["/x"] })).toEqual([]);
    expect(readOnlyRootfsArgs({})).toEqual([]);
  });

  it("on: --read-only, a tmpfs /tmp and one tmpfs per writable path a non-root user can write", () => {
    expect(readOnlyRootfsArgs({ readOnlyRootfs: true, writablePaths: ["/app/.next/cache", "/tmp", "/app/.next/cache"] })).toEqual([
      "--read-only",
      "--tmpfs '/tmp:rw,nosuid,nodev,mode=1777'",
      "--tmpfs '/app/.next/cache:rw,nosuid,nodev,mode=1777'",
    ]);
  });

  it("a path that slipped past the DTO never reaches the run line", () => {
    expect(readOnlyRootfsArgs({ readOnlyRootfs: true, writablePaths: ["relative", "/a/../etc", "/x;rm -rf /", "/"] })).toEqual(["--read-only", "--tmpfs '/tmp:rw,nosuid,nodev,mode=1777'"]);
  });

  it("the deploy's docker run carries the flags", () => {
    const s = buildRunScript({ id: "abc", name: "a", source: "IMAGE", image: "nginx:alpine", readOnlyRootfs: true, writablePaths: ["/var/cache/nginx"] } as never, "v1");
    const run = s.split("\n").find((l) => l.includes("docker run"))!;
    expect(run).toContain("--read-only");
    expect(run).toContain("--tmpfs '/var/cache/nginx:rw,nosuid,nodev,mode=1777'");
  });

  it("the API accepts absolute plain paths only, at most 16", () => {
    expect(SetReadOnlyRootfsSchema.safeParse({ enabled: true, writablePaths: ["/app/.next/cache"] }).success).toBe(true);
    expect(SetReadOnlyRootfsSchema.safeParse({ enabled: true }).success).toBe(true);
    for (const bad of ["app", "/a/../b", "/..", "/a b", "/a;b", "/"]) expect(SetReadOnlyRootfsSchema.safeParse({ enabled: true, writablePaths: [bad] }).success).toBe(false);
    expect(SetReadOnlyRootfsSchema.safeParse({ enabled: true, writablePaths: Array.from({ length: 17 }, (_, i) => `/p${i}`) }).success).toBe(false);
  });
});
