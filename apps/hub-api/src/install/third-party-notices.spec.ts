import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = join(resolve(__dirname, "../../../.."), "scripts/third-party-notices.mjs");
const MIT = "MIT License\n\nCopyright (c) 2020 Someone\n\nPermission is hereby granted, free of charge...";

/** Fake package directories, the pnpm listing that points at them, and the runner. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "notices-"));
  const pkg = (name: string, files: Record<string, string>) => {
    const d = join(dir, "pkgs", name.replace("/", "+"));
    mkdirSync(d, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text);
    return d;
  };
  const run = (listing: Record<string, unknown[]>, extra: string[] = []) => {
    writeFileSync(join(dir, "licenses.json"), JSON.stringify(listing));
    const out = join(dir, "NOTICES.md");
    const r = spawnSync("node", [SCRIPT, "--title", "tugra-web", "--pnpm-json", join(dir, "licenses.json"), ...extra, "--out", out], { encoding: "utf8" });
    let text = "";
    try {
      text = readFileSync(out, "utf8");
    } catch {
      /* not written */
    }
    return { code: r.status, err: r.stderr, text };
  };
  return { dir, pkg, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("scripts/third-party-notices.mjs", () => {
  it("lists every package with its version, license and homepage, and each distinct license or notice text once", () => {
    const f = fixture();
    try {
      const a = f.pkg("alpha", { LICENSE: MIT, "index.js": "" });
      const b = f.pkg("beta", { "LICENSE.md": MIT }); // the same text: printed once, under both names
      const c = f.pkg("@scope/gamma", { LICENSE: "Apache License 2.0 ...", NOTICE: "Gamma\nCopyright 2021 The Gamma Authors" });
      const r = f.run({
        MIT: [
          { name: "alpha", versions: ["1.0.0"], paths: [a], homepage: "https://alpha.example" },
          { name: "beta", versions: ["2.0.0", "2.1.0"], paths: [b] },
        ],
        "Apache-2.0": [{ name: "@scope/gamma", versions: ["3.0.0"], paths: [c], homepage: "https://gamma.example" }],
      });
      expect(r.code).toBe(0);
      expect(r.text).toContain("# Third-party notices: tugra-web");
      expect(r.text).toContain("- **alpha** 1.0.0 — MIT — https://alpha.example");
      expect(r.text).toContain("- **beta** 2.0.0, 2.1.0 — MIT");
      expect(r.text).toContain("- **@scope/gamma** 3.0.0 — Apache-2.0 — https://gamma.example");
      expect(r.text).toContain("### alpha, beta");
      expect(r.text.split("Permission is hereby granted").length - 1).toBe(1);
      expect(r.text).toContain("Copyright 2021 The Gamma Authors"); // a NOTICE file is carried, not only the license
    } finally {
      f.cleanup();
    }
  });

  it("a package that declares no license uses the License section of its README, or a license only stated in prose that was checked by hand", () => {
    const f = fixture();
    try {
      const d = f.pkg("delta", { "README.md": "# delta\n\n## License\n\nMIT, see the repository.\n\n## Other\n\nnot this" });
      const p = f.pkg("pause", { "Readme.md": "# pause\n\n## License \n\n(The MIT License)\n" });
      const r = f.run({ Unknown: [{ name: "delta", versions: ["1.0.0"], paths: [d] }, { name: "pause", versions: ["0.0.1"], paths: [p] }] });
      expect(r.code).toBe(0);
      expect(r.text).toContain("- **delta** 1.0.0 — see its license text below");
      expect(r.text).toContain("MIT, see the repository.");
      expect(r.text).not.toContain("not this");
      expect(r.text).toContain("- **pause** 0.0.1 —");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a package with no declared license and no license text: nothing is guessed, nothing is written", () => {
    const f = fixture();
    try {
      const e = f.pkg("epsilon", { "index.js": "" });
      const r = f.run({ Unknown: [{ name: "epsilon", versions: ["0.1.0"], paths: [e] }] });
      expect(r.code).toBe(1);
      expect(r.err).toContain("no license declared and no license text found for: epsilon@0.1.0");
      expect(r.text).toBe("");
    } finally {
      f.cleanup();
    }
  });

  it("adds the agent's Go modules from a `go list` listing, with their license files", () => {
    const f = fixture();
    try {
      const g = f.pkg("websocket", { LICENSE: "ISC License\n\nCopyright (c) 2023 Anmol Sethi" });
      writeFileSync(join(f.dir, "modules.txt"), `github.com/coder/websocket v1.8.15 ${g}\n\n`);
      const r = f.run({}, ["--go-modules", join(f.dir, "modules.txt")]);
      expect(r.code).toBe(0);
      expect(r.text).toContain("- **github.com/coder/websocket** v1.8.15 — see its license text below — https://pkg.go.dev/github.com/coder/websocket@v1.8.15");
      expect(r.text).toContain("Copyright (c) 2023 Anmol Sethi");
    } finally {
      f.cleanup();
    }
  });
});
