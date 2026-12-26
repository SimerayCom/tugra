import { describe, expect, it } from "vitest";
import enApps from "./locales/en/apps.json";
import enClusters from "./locales/en/clusters.json";
import enCommon from "./locales/en/common.json";
import enDatabases from "./locales/en/databases.json";
import enDomains from "./locales/en/domains.json";
import enImageScan from "./locales/en/imageScan.json";
import enImport from "./locales/en/import.json";
import enInFlight from "./locales/en/inFlight.json";
import enInstanceUpdate from "./locales/en/instanceUpdate.json";
import enMonitors from "./locales/en/monitors.json";
import enObserve from "./locales/en/observe.json";
import enServers from "./locales/en/servers.json";
import enSettings from "./locales/en/settings.json";
import enStatusPage from "./locales/en/statusPage.json";
import trApps from "./locales/tr/apps.json";
import trClusters from "./locales/tr/clusters.json";
import trCommon from "./locales/tr/common.json";
import trDatabases from "./locales/tr/databases.json";
import trDomains from "./locales/tr/domains.json";
import trImageScan from "./locales/tr/imageScan.json";
import trImport from "./locales/tr/import.json";
import trInFlight from "./locales/tr/inFlight.json";
import trInstanceUpdate from "./locales/tr/instanceUpdate.json";
import trMonitors from "./locales/tr/monitors.json";
import trObserve from "./locales/tr/observe.json";
import trServers from "./locales/tr/servers.json";
import trSettings from "./locales/tr/settings.json";
import trStatusPage from "./locales/tr/statusPage.json";

type Tree = { [key: string]: string | Tree };
const flat = (tree: Tree, prefix = ""): Record<string, string> =>
  Object.fromEntries(Object.entries(tree).flatMap(([k, v]) => (typeof v === "string" ? [[prefix + k, v]] : Object.entries(flat(v, `${prefix}${k}.`)))));
const holes = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

// The panel ships in English. These are the Turkish texts of the screens that have them; they are not offered as a language until all are there.
const FILES = [
  { name: "apps", en: enApps, tr: trApps, whole: /^(dep(Fail|Serving_|NoRollback_|Fix_|Why_|Do_)|logFinder\.|healthSilent\.|depStages\.|depImage\.|depUnverified\.|tabObserve$|rollout_|regLogin\.|clusterData|clusterService|clusterStatefulHint$|registry(Url|User|Token)$)/ },
  { name: "servers", en: enServers, tr: trServers, whole: /^(room\.|cleanupKind_)/ },
  { name: "monitors", en: enMonitors, tr: trMonitors, whole: /^(job\.|channels|kuma\.(push\.|(reason|warning)\.push_))/ },
  { name: "clusters", en: enClusters, tr: trClusters, whole: /^(drain|remove(Node|Open|Title|Intro|Data|Accept)|activate)/ },
  { name: "common", en: enCommon, tr: trCommon, whole: /^(severity\.|help\.guide\.move-from-portainer$)/ },
  { name: "databases", en: enDatabases, tr: trDatabases, whole: /^notStarted$/ },
  { name: "domains", en: enDomains, tr: trDomains, whole: /^/ },
  { name: "imageScan", en: enImageScan, tr: trImageScan, whole: /^/ },
  { name: "import", en: enImport, tr: trImport, whole: /(Portainer(Option|Hint)?$|^reason_portainer_|^stacks\.|^migrateStack)/ },
  { name: "inFlight", en: enInFlight, tr: trInFlight, whole: /^/ },
  { name: "instanceUpdate", en: enInstanceUpdate, tr: trInstanceUpdate, whole: /^/ },
  { name: "observe", en: enObserve, tr: trObserve, whole: /^/ },
  { name: "settings", en: enSettings, tr: trSettings, whole: /^(token(Kind|Project|Limit|Allow|NoLogs|NoProjects|Can|ReadOnly|Orphan|Cli|CopyCli|Done)|updaterReason_restore_running$)/ },
  { name: "statusPage", en: enStatusPage, tr: trStatusPage, whole: /^state\.waiting$/ },
];

describe("Turkish texts", () => {
  it.each(FILES)("$name: every text belongs to an English one, with the same values in it", ({ en, tr }) => {
    const [source, texts] = [flat(en as unknown as Tree), flat(tr as unknown as Tree)];
    expect(Object.keys(texts).filter((k) => !(k in source))).toEqual([]);
    expect(Object.keys(texts).filter((k) => !texts[k].trim() || holes(texts[k]).join() !== holes(source[k]).join())).toEqual([]);
  });

  it.each(FILES)("$name: a translated screen has no text left out", ({ en, tr, whole }) => {
    const texts = flat(tr as unknown as Tree);
    expect(Object.keys(flat(en as unknown as Tree)).filter((k) => whole.test(k) && !(k in texts))).toEqual([]);
  });
});
