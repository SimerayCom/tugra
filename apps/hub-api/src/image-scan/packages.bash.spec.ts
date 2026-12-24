import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPackageListScript, parsePackageList } from "./packages";

const IMAGE = `sha256:${"ab".repeat(32)}`;

/** Runs the real script against a docker stand-in whose container filesystem is a directory. */
describe("package list script", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-pkgs-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "root"));
    writeFileSync(
      join(dir, "bin", "docker"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${dir}/calls"`,
        `case "$1" in`,
        `  inspect) echo "${IMAGE}" ;;`,
        `  cp) p="\${3#*:}"; [ -e "${dir}/cut" ] && { head -c 900 "${dir}/cut"; cat "${dir}/why" >&2; exit 1; }; [ -e "${dir}/root$p" ] || { echo "Error response from daemon: Could not find the file $p in container c" >&2; exit 1; }; tar -chf - -C "$(dirname "${dir}/root$p")" "$(basename "$p")" ;;`,
        "  *) exit 9 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(dir, "bin", "docker"), 0o755);
    writeFileSync(join(dir, "bin", "timeout"), '#!/bin/sh\nshift\nexec "$@"\n');
    chmodSync(join(dir, "bin", "timeout"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, "root", path)), { recursive: true });
    writeFileSync(join(dir, "root", path), text);
  };
  const run = () => {
    const script = buildPackageListScript("tugra_app1").replace("export PATH=", `export PATH=${join(dir, "bin")}:`);
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8" });
    return { code: r.status, out: r.stdout, list: parsePackageList(r.stdout) };
  };

  it("reads a Debian image's installed packages with their source, and leaves out a removed one", () => {
    put("etc/os-release", 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nVERSION_ID="12"\nID=debian\n');
    put(
      "var/lib/dpkg/status",
      [
        "Package: libssl3\nStatus: install ok installed\nSource: openssl\nVersion: 3.0.14-1~deb12u2\n",
        "Package: old\nStatus: deinstall ok config-files\nVersion: 1.0\n",
        "Package: libgcc-s1\nStatus: install ok installed\nSource: gcc-12 (12.2.0-14)\nVersion: 12.2.0-14+b1\nDescription: x\n Package: not-a-record\n",
      ].join("\n"),
    );
    const { list } = run();
    expect(list).toEqual({
      imageId: IMAGE,
      distro: "debian",
      release: "12",
      kind: "dpkg",
      packages: [
        { name: "libssl3", version: "3.0.14-1~deb12u2", source: "openssl", sourceVersion: "3.0.14-1~deb12u2" },
        { name: "libgcc-s1", version: "12.2.0-14+b1", source: "gcc-12", sourceVersion: "12.2.0-14" },
      ],
    });
  });

  it("reads an Alpine image", () => {
    put("etc/os-release", "ID=alpine\nVERSION_ID=3.20.3\n");
    put("lib/apk/db/installed", "C:Q1\nP:libssl3\nV:3.3.2-r0\no:openssl\nF:lib\n\nP:busybox\nV:1.36.1-r29\no:busybox\n");
    expect(run().list?.packages).toEqual([
      { name: "libssl3", version: "3.3.2-r0", source: "openssl", sourceVersion: "3.3.2-r0" },
      { name: "busybox", version: "1.36.1-r29", source: "busybox", sourceVersion: "1.36.1-r29" },
    ]);
  });

  it("reads a distroless image, one file per package", () => {
    put("etc/os-release", "ID=debian\nVERSION_ID=12\n");
    put("var/lib/dpkg/status.d/libc6", "Package: libc6\nVersion: 2.36-9+deb12u8\nSource: glibc");
    put("var/lib/dpkg/status.d/tzdata", "Package: tzdata\nVersion: 2024a-0+deb12u1");
    const { list } = run();
    expect(list?.packages.map((p) => p.source).sort()).toEqual(["glibc", "tzdata"]);
    expect(list?.packages.find((p) => p.name === "libc6")?.version).toBe("2.36-9+deb12u8");
  });

  it("a copy that broke off fails; it is never a shorter list or an image without packages", () => {
    writeFileSync(join(dir, "cut"), "Package: a\nVersion: 1\n\n".repeat(200));
    for (const why of ["unexpected EOF", "Error response from daemon: No such container: tugra_app1", "dial unix /var/run/docker.sock: connect: no such file or directory"]) {
      writeFileSync(join(dir, "why"), why);
      const { code, list } = run();
      expect([why, code, list]).toEqual([why, 7, null]);
    }
  });

  it("an image without a package database says so", () => {
    expect(run().list).toMatchObject({ kind: "none", distro: "", packages: [] });
  });

  it("only copies out of the container: nothing of the image is run", () => {
    put("etc/os-release", "ID=alpine\nVERSION_ID=3.20.3\n");
    run();
    const calls = spawnSync("cat", [join(dir, "calls")], { encoding: "utf8" }).stdout.trim().split("\n");
    expect(calls.every((c) => /^(inspect|cp) /.test(c))).toBe(true);
  });
});

describe("parsePackageList", () => {
  it("refuses a frame that was cut, has no image id or holds no readable package", () => {
    const whole = `TUGRA_PKGS v1\nimage ${IMAGE}\nkind none\nos \nlist H4sIAAAAAAAAAwMAAAAAAAAAAAA=\nTUGRA_PKGS_END\n`;
    expect(parsePackageList(whole)).toMatchObject({ kind: "none" });
    expect(parsePackageList(whole.replace("TUGRA_PKGS_END\n", ""))).toBeNull();
    expect(parsePackageList(whole.replace(IMAGE, "sha256:x"))).toBeNull();
    expect(parsePackageList(whole.replace("kind none", "kind dpkg"))).toBeNull();
    expect(parsePackageList(whole.replace(/list .*/, "list AAAA"))).toBeNull();
  });

  it("takes only a container name into the script", () => {
    for (const bad of ["", "a b", "x;id", "$(id)", "-x", "a'b"]) expect(() => buildPackageListScript(bad)).toThrow("not a container name");
  });
});
