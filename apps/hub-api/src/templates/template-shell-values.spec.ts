import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectTemplateExceptions, exceptionGivesHost, templateGivesHost } from "../deploy/compose-safety";
import { parseComposeYaml } from "../deploy/compose-yaml";
import { TEMPLATES } from "./catalog";
import { templateShellValues } from "./template-shell-values";

type Svc = Record<string, unknown>;
const services = (text: string) => ((parseComposeYaml(text) as { services?: Record<string, Svc> }).services ?? {}) as Record<string, Svc>;
const words = (v: unknown): string => (Array.isArray(v) ? v.join("\n") : typeof v === "string" ? v : "");

describe("values in the shell lines of templates", () => {
  it("no service of a template that holds the server has a value written into its command", () => {
    const host = Object.values(TEMPLATES).filter((t) => templateGivesHost(t.composeFile));
    expect(host.length).toBeGreaterThan(3);
    const holds = (t: { composeFile: string }, name: string) => collectTemplateExceptions(t.composeFile).some((e) => e.startsWith(`${name}|`) && exceptionGivesHost(e));
    const found = host.flatMap((t) =>
      Object.entries(services(templateShellValues(t.composeFile))).filter(([n]) => holds(t, n)).flatMap(([n, s]) => ["command", "entrypoint"].filter((k) => /(^|[^$])(\$\$)*\$(\{|[A-Za-z_])/.test(words(s[k]))).map((k) => `${t.slug}/${n}/${k}`)),
    );
    expect(found).toEqual([]);
  });

  it("wireguard-easy: the shell gets the value as a value, whatever is in it", () => {
    const text = templateShellValues(TEMPLATES["wireguard-easy"].composeFile);
    const s = services(text)["wg-easy"];
    expect(s.environment).toContain("_PASSWORD=${PASSWORD_ADMIN}");
    const dir = mkdtempSync(join(tmpdir(), "tugra-wg-"));
    try {
      writeFileSync(join(dir, "wgpw"), '#!/bin/bash\nprintf %s "$1" > "$OUT/got"\necho "PASSWORD_HASH=\'h\'"\n');
      writeFileSync(join(dir, "dumb-init"), '#!/bin/bash\necho "started $PASSWORD_HASH $*"\n');
      for (const f of ["wgpw", "dumb-init"]) chmodSync(join(dir, f), 0o755);
      for (const value of ["plain123", "a'; touch $OUT/x; '", "$(touch $OUT/x)`touch $OUT/x`\"; touch $OUT/x; \"", "with space $HOME \\ end"]) {
        const line = ((s.entrypoint as string[])[2]).replaceAll("$$", () => "$").replaceAll("/pass-hash", `${dir}/pass-hash`);
        const r = spawnSync("bash", ["-c", line], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, OUT: dir, _PASSWORD: value } });
        expect([value, r.status, r.stdout.trim()]).toEqual([value, 0, "started h node server.js"]);
        expect(readFileSync(join(dir, "got"), "utf8")).toBe(value);
        expect(spawnSync("test", ["-e", join(dir, "x")]).status).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("every other text stays as it is", () => {
    for (const t of Object.values(TEMPLATES)) if (t.slug !== "wireguard-easy") expect(templateShellValues(t.composeFile)).toBe(t.composeFile);
  });
});
