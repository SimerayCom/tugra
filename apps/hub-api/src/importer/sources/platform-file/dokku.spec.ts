import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DOKKU_QUESTIONS } from "./dokku";
import { PlatformFileError } from "./fields";
import { readPlatformFiles } from "./read";
import type { SettledApp } from "./settle";

/** Real answers of Dokku 0.38.34 for the app "shop", one after the other as the command on the screen writes them. */
const fx = (name: string) => readFileSync(join(__dirname, "..", "..", "__fixtures__", "dokku", `${name}.txt`), "utf8").trimEnd();
const SHOP = ["version", "plugin_list", "apps_list", ...DOKKU_QUESTIONS.map((q) => `${q.replace(":", "_")}_shop`)].map(fx).join("\n");

const read = (...files: Array<[string, string]>) => readPlatformFiles(files.map(([name, text]) => ({ name, text })), () => "made");
const app = (r: ReturnType<typeof read>, name: string): SettledApp => r.apps.find((a) => a.name === name)!;
const notes = (r: ReturnType<typeof read>) => r.notes.map((n) => `${n.code} ${n.field}`);
const ask = (question: string, answer: string, exit = 0) => `$ dokku ${question}\n${answer}\n[exit ${exit}]`;
const apps = (...names: string[]) => ask("apps:list", `=====> My Apps\n${names.join("\n")}`);

describe("the settings of a Dokku server", () => {
  it("makes an app of the real answers: build, port, limits, restart, grace period, mounts, domains, and the names of its variables", () => {
    const r = read(["dokku.txt", SHOP]);
    expect(r.format).toBe("dokku");
    expect(r.apps.map((a) => [a.name, a.ref])).toEqual([["shop", "dokku:shop"], ["worker", "dokku:worker"]]);
    const shop = app(r, "shop");
    expect(shop).toMatchObject({
      role: "web", needsRepository: true, usable: true, repository: null, domains: ["shop.example.com", "www.shop.example.com"],
      limits: { memoryMb: 512, cpus: 1 }, restart: { restartPolicy: "on-failure", maxRetries: 10 }, deploy: { stopGracePeriodSec: 30 },
      volumes: [{ name: "shop-uploads", path: "/app/uploads" }],
    });
    expect(shop.create).toMatchObject({ source: "GIT", buildType: "DOCKERFILE", containerPort: 5000 });
    expect([...shop.missing.keys()]).toEqual(["DATABASE_URL", "MULTI", "NODE_ENV"]);
    expect(notes(r)).toEqual(expect.arrayContaining(["processes shop.processes", "replicas shop.scale", "docker_options shop.dockerOptions.deploy", "volume_data shop.storage", "domain_later shop.domains"]));
    expect(notes(r).some((n) => n.startsWith("service_plugin"))).toBe(false); // only core plugins there
  });

  it("knows the file by what is in it, not by its name, and with Windows line ends", () => {
    expect(read(["notes from the server", SHOP]).format).toBe("dokku");
    expect(read(["dokku.txt", SHOP.replace(/\n/g, "\r\n")]).apps).toEqual(read(["dokku.txt", SHOP]).apps);
    expect(() => read(["dokku.txt", "nothing of the kind"])).toThrow(PlatformFileError);
    expect(() => read(["dokku.txt", SHOP], ["fly.toml", 'app = "x"\n[env]\nA = "1"'])).toThrow(/mixed_platforms/);
  });

  it("knows the repository of git:sync and the image of an image deploy", () => {
    const source = (kind: string, from: string) => `=====> x app information\n       App deploy source:   ${kind}\n       App deploy source metadata: ${from}`;
    const r = read(["dokku.txt", [
      apps("synced", "imaged", "pushed"),
      ask("apps:report synced", source("git-sync", "https://github.com/acme/synced.git#0a1b2c3d")),
      ask("apps:report imaged", source("docker-image", "ghcr.io/acme/imaged:1.2")),
      ask("apps:report pushed", source("git-push", "0a1b2c3d")),
    ].join("\n")]);
    expect(app(r, "synced")).toMatchObject({ repository: "https://github.com/acme/synced.git", needsRepository: false });
    expect(app(r, "imaged").create).toMatchObject({ source: "IMAGE", image: "ghcr.io/acme/imaged:1.2" });
    expect(app(r, "pushed")).toMatchObject({ repository: null, needsRepository: true });
  });

  it("an app without a web process is a worker without an address; one that is scaled to zero says so", () => {
    const scale = (rows: string) => `-----> Scaling for x\nproctype: qty\n--------: ---\n${rows}`;
    const r = read(["dokku.txt", [apps("jobs", "off"), ask("ps:scale jobs", scale("worker: 2")), ask("ps:scale off", scale("web:  0"))].join("\n")]);
    expect(app(r, "jobs")).toMatchObject({ role: "worker", create: { exposeMode: "none" } });
    expect(app(r, "off").role).toBe("web");
    expect(notes(r)).toEqual(expect.arrayContaining(["processes jobs.processes", "scaled_to_zero off.replicas"]));
  });

  it("nothing is lost quietly: a failed answer, a mount in another form, an unknown build and a database plugin are listed", () => {
    const r = read(["dokku.txt", [
      ask("plugin:list", "  apps                 0.38.34 enabled    dokku core apps plugin\n  postgres             1.41.0 enabled    dokku postgres service plugin\n  redis                1.39.0 disabled   dokku redis service plugin"),
      apps("shop"),
      ask("resource:report shop", " !     something went wrong with secret-looking text", 1),
      ask("storage:list shop", "-----> shop volume bind-mounts:\n       named:/data\n       /srv/a:/a:ro"),
    ].join("\n")]);
    expect(notes(r)).toEqual(expect.arrayContaining(["service_plugin postgres", "report_failed dokku resource:report shop", "invalid_value shop.storage", "builder_unknown shop.builder"]));
    expect(notes(r)).not.toContain("service_plugin redis");
    expect(JSON.stringify(r.notes)).not.toContain("secret-looking");
    expect(app(r, "shop").volumes).toEqual([{ name: "a", path: "/a" }]);
  });
});

it("a file with many empty lines is read quickly", () => {
  const started = Date.now();
  read(["dokku.txt", `${apps("shop")}\n$ dokku plugin:list${"\n".repeat(400_000)}`]);
  expect(Date.now() - started).toBeLessThan(5_000);
});

describe("the values of several apps of one server", () => {
  const two = [apps("shop", "blog"), ask("config:keys shop", "DATABASE_URL\nTOKEN\nDOKKU_APP_TYPE\nGIT_REV"), ask("config:keys blog", "DATABASE_URL\nTITLE")].join("\n");
  const value = (a: SettledApp, key: string) => a.variables.get(key)?.value;

  it("a file named after an app goes to that app alone", () => {
    const r = read(["dokku.txt", two], ["shop.env", 'DATABASE_URL="postgres://shop"\nEXTRA=1\nDOKKU_APP_TYPE=herokuish'], ["blog.env", 'DATABASE_URL="postgres://blog"']);
    expect(value(app(r, "shop"), "DATABASE_URL")).toBe("postgres://shop");
    expect(value(app(r, "shop"), "EXTRA")).toBe("1");
    expect(value(app(r, "blog"), "DATABASE_URL")).toBe("postgres://blog");
    expect(app(r, "blog").variables.has("EXTRA")).toBe(false);
    expect([...app(r, "shop").missing.keys()]).toEqual(["TOKEN"]);
    expect([...app(r, "shop").variables.keys()].filter((k) => k.startsWith("DOKKU"))).toEqual([]);
  });

  it("a value that two apps name goes to neither: the address of one app's database is not handed to another", () => {
    const r = read(["dokku.txt", two], [".env", "DATABASE_URL=postgres://which\nTITLE=Hello\nNOBODY=1"]);
    expect(r.apps.map((a) => value(a, "DATABASE_URL"))).toEqual([undefined, undefined]);
    expect(value(app(r, "blog"), "TITLE")).toBe("Hello");
    expect(notes(r)).toEqual(expect.arrayContaining(["dotenv_shared DATABASE_URL", "dotenv_unused NOBODY"]));
    expect(JSON.stringify(r.notes)).not.toContain("which");
  });

  it("the file of one app does not make the shared value of another file belong to the second app, in any order", () => {
    const files: Array<[string, string]> = [["shop.env", "DATABASE_URL=postgres://shop\nTOKEN=own"], [".env", "DATABASE_URL=postgres://which\nTOKEN=other"]];
    for (const order of [files, [...files].reverse()]) {
      const r = read(["dokku.txt", two], ...order);
      expect(r.apps.map((a) => value(a, "DATABASE_URL"))).toEqual(["postgres://shop", undefined]);
      expect(value(app(r, "shop"), "TOKEN")).toBe("own");
      expect(notes(r)).toContain("dotenv_shared DATABASE_URL");
    }
  });

  it("the only app of a server gets every value", () => {
    const r = read(["dokku.txt", [apps("shop"), ask("config:keys shop", "TOKEN")].join("\n")], [".env", "TOKEN=1\nMORE=2"]);
    expect([value(app(r, "shop"), "TOKEN"), value(app(r, "shop"), "MORE")]).toEqual(["1", "2"]);
  });
});
