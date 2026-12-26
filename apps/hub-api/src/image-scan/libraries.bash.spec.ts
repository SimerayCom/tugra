import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildLibraryListScript, parseLibraryList } from "./libraries";

/** Runs the real script against a docker stand-in that streams a directory. The script needs GNU tar, as the servers have. */
const GNU_TAR = /GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "");

describe("library list script", () => {
  let dir: string;
  const docker = (body: string) => {
    writeFileSync(join(dir, "bin", "docker"), `#!/bin/sh\necho "$*" >> "${dir}/calls"\n[ "$1" = export ] || exit 9\n${body}\n`);
    chmodSync(join(dir, "bin", "docker"), 0o755);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-libs-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "root", "etc"), { recursive: true });
    docker(`exec tar -cf - -C "${dir}/root" .`);
    writeFileSync(join(dir, "bin", "timeout"), '#!/bin/sh\nshift\nexec "$@"\n');
    chmodSync(join(dir, "bin", "timeout"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, "root", path)), { recursive: true });
    writeFileSync(join(dir, "root", path), text);
  };
  const run = () => {
    const r = spawnSync("bash", ["-s"], { input: buildLibraryListScript("tugra_app1").replace("export PATH=", `export PATH=${join(dir, "bin")}:`), encoding: "utf8" });
    return { code: r.status, list: parseLibraryList(r.stdout) };
  };

  if (!GNU_TAR) {
    it("says so on a server without GNU tar, instead of an image without libraries", () => expect(run()).toEqual({ code: 9, list: null }));
    return;
  }

  it("reads the outermost name and version of every installed npm package, and no test fixture", () => {
    put("app/node_modules/lodash/package.json", JSON.stringify({ name: "lodash", repository: { name: "no", version: "9" }, files: ["name", "version"], description: 'say "hi" \\', version: "4.17.20" }));
    put("app/node_modules/bad/package.json", "{");
    put("app/node_modules/@scope/a/package.json", '{\n  "version" : "1.0.0-rc.1",\n  "name": "@scope/a"\n}\n');
    put("app/node_modules/x/node_modules/lodash/package.json", '{"name":"lodash","version":"3.0.0"}');
    put("app/node_modules/x/test/node_modules/fake/package.json", '{"name":"fake","version":"1.0.0"}');
    put("app/node_modules/x/dist/package.json", '{"type":"module"}');
    put("app/node_modules/.pnpm/react@18.0.0/node_modules/react/package.json", '{"name":"react","version":"18.0.0"}');
    put("usr/local/lib/node_modules/npm/node_modules/tar/package.json", '{"name":"tar","version":"6.1.0"}');
    const { code, list } = run();
    expect(code).toBe(0);
    expect(list?.map((l) => `${l.name} ${l.version} ${l.root} ${l.tool}`).sort()).toEqual([
      "@scope/a 1.0.0-rc.1 /app false",
      "lodash 3.0.0 /app false",
      "lodash 4.17.20 /app false",
      "react 18.0.0 /app false",
      "tar 6.1.0 /usr/local/lib true",
    ]);
  });

  it("reads Python packages from their headers", () => {
    put("usr/local/lib/python3.12/site-packages/Foo_Bar-1.0.dist-info/METADATA", "Metadata-Version: 2.1\nName: Foo_Bar\nVersion: 1.0\n\nName: not-me\n");
    put("usr/local/lib/python3.12/site-packages/pip-23.0.dist-info/METADATA", "Name: pip\r\nVersion: 23.0\r\n\r\n");
    expect(run().list?.map((l) => [l.name, l.version, l.tool])).toEqual([["foo-bar", "1.0", false], ["pip", "23.0", true]]);
  });

  it("reads a manifest that is only a hard link to the package manager's store, wherever it is linked", () => {
    docker(`exec tar --sort=name -cf - -C "${dir}/root" .`);
    const link = (from: string, to: string) => {
      mkdirSync(dirname(join(dir, "root", to)), { recursive: true });
      linkSync(join(dir, "root", from), join(dir, "root", to));
    };
    put("root/store/ab/cdef", '{"name":"lodash","version":"4.17.20"}');
    link("root/store/ab/cdef", "usr/src/app/node_modules/lodash/package.json");
    link("root/store/ab/cdef", "usr/src/web/node_modules/@x/lodash/package.json");
    put("root/store/ab/meta", "Name: Flask\nVersion: 2.0\n\n");
    link("root/store/ab/meta", "usr/src/venv/site-packages/flask-2.0.dist-info/METADATA");
    put("usr/src/app/node_modules/plain/package.json", '{"name":"plain","version":"1.0.0"}');
    const { code, list } = run();
    expect(code).toBe(0);
    expect(list?.map((l) => `${l.kind} ${l.name} ${l.version}`).sort()).toEqual(["npm lodash 4.17.20", "npm plain 1.0.0", "pypi flask 2.0"]);
  });

  it("takes no option for tar from the name of a file in the image", () => {
    docker(`exec tar --sort=name -cf - -C "${dir}/root" -- "--to-command=touch ${dir.replaceAll("/", "_")}" app`);
    const odd = join(dir, "root", `--to-command=touch ${dir.replaceAll("/", "_")}`);
    writeFileSync(odd, '{"name":"a","version":"1.0.0"}');
    mkdirSync(join(dir, "root", "app/node_modules/a"), { recursive: true });
    linkSync(odd, join(dir, "root", "app/node_modules/a/package.json"));
    expect(run()).toEqual({ code: 8, list: null });
  });

  it("npm as a dependency of the app is the app's to update", () => {
    put("app/node_modules/npm/package.json", '{"name":"npm","version":"9.0.0"}');
    put("usr/local/lib/node_modules/npm/package.json", '{"name":"npm","version":"10.0.0"}');
    expect(run().list?.map((l) => [l.version, l.tool]).sort()).toEqual([["10.0.0", true], ["9.0.0", false]]);
  });

  it("an image without libraries is an empty list; an export that broke off is none", () => {
    put("etc/hostname", "x");
    expect(run()).toEqual({ code: 0, list: [] });
    put("app/node_modules/a/package.json", '{"name":"a","version":"1.0.0"}');
    docker(`tar -cf - -C "${dir}/root" .; exit 1`);
    expect(run()).toEqual({ code: 7, list: null });
  });

  it("only exports the container: nothing of the image is run", () => {
    put("app/node_modules/a/package.json", '{"name":"a","version":"1.0.0"}');
    run();
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("export tugra_app1\n");
  });
});

describe("parseLibraryList", () => {
  const frame = (list: string) => `TUGRA_LIBS v1\nlist ${gzipSync(list).toString("base64")}\nTUGRA_LIBS_END\n`;

  it("refuses a frame that was cut", () => {
    const whole = frame("npm\ta\t1.0.0\t/app\tA\n");
    expect(parseLibraryList(whole)).toHaveLength(1);
    expect(parseLibraryList(whole.replace("TUGRA_LIBS_END\n", ""))).toBeNull();
    expect(parseLibraryList(whole.replace(/list .*/, "list AAAA"))).toBeNull();
  });

  it("drops what does not read as a package, and keeps the app's copy over npm's own", () => {
    const list = parseLibraryList(frame(["npm\ta b\t1.0.0\t/app\tA", "npm\tc\t$(id)\t/app\tA", "gem\td\t1\t/\tA", "npm\te\t1.0.0\t/usr/local/lib\tT", "npm\te\t1.0.0\t/app\tA", ""].join("\n")));
    expect(list).toEqual([{ kind: "npm", name: "e", version: "1.0.0", root: "/app", tool: false }]);
  });

  it("leaves a distribution's own Python packages to the system packages", () => {
    const text = frame(["pypi\trequests\t2.28.1\t/usr/lib/python3/dist-packages\tA", "pypi\tflask\t2.0\t/usr/lib/python3.12/site-packages\tA", "pypi\turllib3\t1.0\t/usr/lib/python3.12/site-packages\tA"].join("\n"));
    expect(parseLibraryList(text, new Set(["py3-urllib3"]))?.map((l) => l.name)).toEqual(["flask"]);
  });

  it("takes only a container name into the script", () => {
    for (const bad of ["", "a b", "x;id", "$(id)", "-x", "a'b"]) expect(() => buildLibraryListScript(bad)).toThrow("not a container name");
  });
});
