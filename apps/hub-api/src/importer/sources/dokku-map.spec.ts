import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mapDokkuApp, parseAppsList, parseConfigKeys, parseReport, parseScale, parseStorageList } from "./dokku-map";

/** Real `dokku` 0.38.34 output (official dokku/dokku image, synthetic app "shop"; see the first line of each file for the command). */
const fx = (name: string) => readFileSync(join(__dirname, "..", "__fixtures__", "dokku", `${name}.txt`), "utf8");

describe("Dokku CLI output (real 0.38.34 text)", () => {
  it("the fixtures are what they claim: Dokku 0.38.34, commands that succeeded", () => {
    expect(fx("version")).toContain("dokku version 0.38.34");
    for (const f of ["apps_list", "domains_report_shop", "ps_scale_shop", "config_keys_shop", "storage_list_shop"]) expect(fx(f)).toContain("[exit 0]");
  });

  it("reads the app list, a report's key/value lines, variable names, bind mounts and the process scale", () => {
    expect(parseAppsList(fx("apps_list"))).toEqual(["shop", "worker"]);
    expect(parseReport(fx("domains_report_shop"))["domains app vhosts"]).toBe("shop.localhost shop.example.com www.shop.example.com");
    expect(parseReport(fx("builder_report_shop"))["builder computed selected"]).toBe("dockerfile");
    expect(parseConfigKeys(fx("config_keys_shop"))).toEqual(["DATABASE_URL", "MULTI", "NODE_ENV"]);
    expect(parseStorageList(fx("storage_list_shop"))).toEqual([{ hostPath: "/var/lib/dokku/data/storage/shop-uploads", mountPath: "/app/uploads" }]);
    expect(parseScale(fx("ps_scale_shop"))).toEqual({ web: 2, worker: 1 });
  });

  it("maps an app: its local build, real domains (not the generated .localhost one), proxied port, variable names only, mounts, scale and limits", () => {
    const app = mapDokkuApp("shop", {
      builder: fx("builder_report_shop"),
      domains: fx("domains_report_shop"),
      ports: fx("ports_report_shop"),
      ps: fx("ps_report_shop"),
      resource: fx("resource_report_shop"),
      dockerOptions: fx("docker-options_report_shop"),
      configKeys: fx("config_keys_shop"),
      storage: fx("storage_list_shop"),
      scale: fx("ps_scale_shop"),
    }, "srv1");
    expect(app).toMatchObject({ sourceRef: "shop", kind: "image", buildPack: "dockerfile", image: "dokku/shop:latest", imageOrigin: "local", serverRef: "srv1", ports: [5000], replicas: 2, limits: { memoryMb: 512, cpus: 1 }, restart: "on-failure:10" });
    expect(app.domains?.map((d) => d.host)).toEqual(["shop.example.com", "www.shop.example.com"]);
    expect(app.domains?.[0]).toEqual({ host: "shop.example.com", primary: true }); // TLS is not read (no capture of the letsencrypt plugin)
    expect(app.env).toEqual([{ key: "DATABASE_URL" }, { key: "MULTI" }, { key: "NODE_ENV" }]);
    expect(JSON.stringify(app)).not.toContain("postgres://"); // no value ever reaches the fleet
    expect(app.volumes).toEqual([{ hostPath: "/var/lib/dokku/data/storage/shop-uploads", mountPath: "/app/uploads", type: "bind", ownerRef: "shop" }]);
    expect(app.notCarried?.map((n) => n.field).sort()).toEqual(["dockerOptions.deploy", "processes"]);
  });

  it("the names Dokku generates by itself are not the app's (from the global vhosts it reports); domains turned off means none", () => {
    const report = (vhosts: string, enabled = "true") => `=====> shop domains information\n       Domains app enabled:           ${enabled}\n       Domains app vhosts:            ${vhosts}\n       Domains global enabled:        true\n       Domains global vhosts:         dokku.test apps.example.org\n`;
    expect(mapDokkuApp("shop", { domains: report("shop.dokku.test shop.apps.example.org shop.localhost shop.example.com") }).domains).toEqual([{ host: "shop.example.com", primary: true }]);
    expect(mapDokkuApp("shop", { domains: report("shop.example.com", "false") }).domains).toBeUndefined();
  });

  it("a report line is read up to its first colon, and a line of nothing but spaces takes no time", () => {
    expect(parseReport("       Ports map:   http:80:5000 \n   :no name\nnot a line: 1\n")).toEqual({ "ports map": "http:80:5000" });
    const begin = Date.now();
    parseReport(`${" ".repeat(400_000)}\n`);
    expect(Date.now() - begin).toBeLessThan(1000);
  });

  it("a web process scaled to 0 is reported, not carried as zero replicas; every variable name is kept", () => {
    const app = mapDokkuApp("shop", { scale: "proctype: qty\n--------: ---\nweb:  0\n", configKeys: "DOKKU_APP_TYPE\nGIT_REV\nAPI_URL\n" });
    expect(app.replicas).toBe(1);
    expect(app.notCarried).toEqual([expect.objectContaining({ field: "replicas" })]);
    expect(app.env?.map((e) => e.key)).toEqual(["DOKKU_APP_TYPE", "GIT_REV", "API_URL"]);
  });

  it("an app Dokku has nothing on maps to a minimal one, never to invented values", () => {
    const app = mapDokkuApp("worker", {});
    expect(app).toEqual({ sourceRef: "worker", name: "worker", kind: "image", buildPack: "unknown", image: "dokku/worker:latest", imageOrigin: "local", replicas: 1 });
  });
});
