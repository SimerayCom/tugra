import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retagFromContainerLines } from "./deploy-script";

const bashAvailable = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const REF = "tugra_app1:dep1";

/**
 * A fake `docker` that knows images by name (a file per tag) and containers by name (their image name and id): enough to see the
 * re-naming of an image an outside cleanup un-named, and that nothing else is touched.
 */
function world(o: { tagged: boolean; ctrImage?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "tugra-retag-"));
  const log = join(dir, "log");
  writeFileSync(log, "");
  writeFileSync(
    join(dir, "docker"),
    [
      "#!/bin/bash",
      `echo "$*" >> ${log}`,
      'if [ "$1 $2" = "image inspect" ]; then [ -f "' + dir + '/img_$3" ] && exit 0 || exit 1; fi',
      'if [ "$1" = "inspect" ]; then',
      `  [ "$4" = "tugra_app1" ] || exit 1`,
      `  [ "$3" = "{{.Config.Image}}" ] && { echo "${o.ctrImage ?? REF}"; exit 0; }`,
      '  [ "$3" = "{{.Image}}" ] && { echo "sha256:abc"; exit 0; }',
      "fi",
      'if [ "$1" = "tag" ]; then touch "' + dir + '/img_$3"; exit 0; fi',
      "exit 0",
    ].join("\n"),
  );
  chmodSync(join(dir, "docker"), 0o755);
  if (o.tagged) writeFileSync(join(dir, `img_${REF}`), "");
  const run = () => spawnSync("bash", ["-c", retagFromContainerLines(REF, ["tugra_app1", "tugra_app1__prev"], "TUGRA_ROLLBACK").join("\n") + `\ndocker image inspect ${REF} && echo PRESENT || echo MISSING`], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  return { run, calls: () => readFileSync(log, "utf8"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

(bashAvailable ? describe : describe.skip)("a rollback names the live image again when an outside cleanup took its name", () => {
  it("names the image again from the container that runs it (same id), and says so", () => {
    const w = world({ tagged: false });
    const r = w.run();
    expect(r.stdout.toString()).toContain("had lost its name; named it again from container tugra_app1");
    expect(r.stdout.toString()).toContain("PRESENT");
    expect(w.calls()).toContain(`tag sha256:abc ${REF}`);
    w.done();
  });
  it("leaves a present name alone: no tag, nothing else", () => {
    const w = world({ tagged: true });
    expect(w.run().stdout.toString()).toContain("PRESENT");
    expect(w.calls()).not.toMatch(/^tag /m);
    w.done();
  });
  it("never names an image after a container that runs another version: the rollback then refuses as before", () => {
    const w = world({ tagged: false, ctrImage: "tugra_app1:other" });
    expect(w.run().stdout.toString()).toContain("MISSING");
    expect(w.calls()).not.toMatch(/^tag /m);
    w.done();
  });
});
