import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "../../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const MC_DIR = "deploy/third-party/mc";

// The agent image redistributes the AGPL MinIO client binary. Its license, notices and the directions to its
// corresponding source must ship next to it, and every place that names the release must name the pinned one.
describe("agent image: bundled mc license compliance (static guards)", () => {
  const df = read("deploy/Dockerfile.agent");
  const pinned = /ARG MC_VERSION=(RELEASE\.[0-9TZ-]+)/.exec(df)?.[1];

  it("pins an mc release", () => {
    expect(pinned).toMatch(/^RELEASE\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/);
  });

  it("copies the AGPL text, the notices, the source directions and the SPDX declaration into the runtime image", () => {
    for (const f of ["LICENSE", "NOTICE", "CREDITS", "SOURCE.md", "mc.spdx.json"]) expect(existsSync(join(ROOT, MC_DIR, f))).toBe(true);
    expect(read(`${MC_DIR}/LICENSE`)).toContain("GNU AFFERO GENERAL PUBLIC LICENSE");
    const runtime = df.split(/^FROM /m).slice(-1)[0];
    expect(runtime).toContain("COPY --from=mc /out/mc /usr/local/bin/mc");
    expect(runtime).toContain(`COPY ${MC_DIR}/ /usr/share/doc/tugra-agent/third-party/mc/`);
    expect(runtime).toContain("COPY NOTICE /usr/share/doc/tugra-agent/NOTICE");
  });

  it("the SPDX declaration names the license and the pinned release, so the image SBOM carries both", () => {
    const doc = JSON.parse(read(`${MC_DIR}/mc.spdx.json`)) as { packages: { name: string; versionInfo: string; licenseDeclared: string; licenseConcluded: string }[] };
    const mc = doc.packages.find((p) => p.name === "github.com/minio/mc");
    expect(mc).toMatchObject({ versionInfo: pinned, licenseDeclared: "AGPL-3.0-or-later", licenseConcluded: "AGPL-3.0-or-later" });
  });

  it("the image build fails when the bundled metadata names another release or binary than the one it fetches", () => {
    const mcStage = df.split(/^FROM /m).find((st) => st.startsWith("debian:bookworm-slim AS mc")) ?? "";
    expect(mcStage).toContain("COPY deploy/third-party/mc/SOURCE.md deploy/third-party/mc/mc.spdx.json /meta/");
    expect(mcStage).toContain('grep -q "Release: ${MC_VERSION} " /meta/SOURCE.md');
    expect(mcStage).toContain('grep -q "$S" /meta/SOURCE.md');
    expect(mcStage).toContain('/meta/mc.spdx.json');
  });

  it("the source directions, the SPDX document and the repository NOTICE all point at the pinned release's source archive", () => {
    const archive = `releases/download/mc-${pinned}/mc-corresponding-source-${pinned}.tar.gz`;
    expect(read(`${MC_DIR}/SOURCE.md`)).toContain(archive);
    expect(read(`${MC_DIR}/mc.spdx.json`)).toContain(archive);
    expect(read("NOTICE")).toContain(archive);
  });
});
