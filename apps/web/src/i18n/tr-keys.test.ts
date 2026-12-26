import { describe, expect, it } from "vitest";
import enApps from "./locales/en/apps.json";
import enMonitors from "./locales/en/monitors.json";
import enServers from "./locales/en/servers.json";
import trApps from "./locales/tr/apps.json";
import trMonitors from "./locales/tr/monitors.json";
import trServers from "./locales/tr/servers.json";

type Tree = { [key: string]: string | Tree };
const flat = (tree: Tree, prefix = ""): Record<string, string> =>
  Object.fromEntries(Object.entries(tree).flatMap(([k, v]) => (typeof v === "string" ? [[prefix + k, v]] : Object.entries(flat(v, `${prefix}${k}.`)))));
const holes = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

// The panel ships in English. These are the Turkish texts of the screens that have them; they are not offered as a language until all are there.
const FILES = [
  { name: "apps", en: enApps, tr: trApps, whole: /^(dep(Fail|Serving_|NoRollback_|Fix_|Why_|Do_)|logFinder\.|healthSilent\.|regLogin\.|registry(Url|User|Token)$)/ },
  { name: "servers", en: enServers, tr: trServers, whole: /^(room\.|cleanupKind_)/ },
  { name: "monitors", en: enMonitors, tr: trMonitors, whole: /^(job\.|channels|kuma\.(push\.|(reason|warning)\.push_))/ },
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
