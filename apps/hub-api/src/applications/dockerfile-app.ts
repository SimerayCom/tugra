import { BadRequestException } from "@nestjs/common";
import type { SetBuildInput } from "./dto";

/**
 * A Dockerfile app: a Git-kind build with no repository, only the Dockerfile text stored on the app. Deliberately not a
 * source kind of its own: a hub rolled back to an older image reads such a row (an unknown enum value would fail the whole query).
 */
export function isDockerfileApp(app: { source?: string | null; gitUrl?: string | null; inlineDockerfile?: string | null }): boolean {
  return app.source === "GIT" && !app.gitUrl && !!app.inlineDockerfile;
}

/** The refusal every repository-only action answers with for a Dockerfile app. */
export const NO_REPOSITORY = "this app is built from the Dockerfile you entered and has no repository";

/** The build settings of a Dockerfile app: the Dockerfile text is its only source, nothing that reads a repository applies. */
export function assertDockerfileAppBuild(input: SetBuildInput): void {
  if (input.buildType !== "DOCKERFILE" || !input.inlineDockerfile) throw new BadRequestException(`${NO_REPOSITORY}: it stays a Dockerfile build with the Dockerfile text set`);
  const commit = input.sourceCommitMode !== undefined && input.sourceCommitMode !== "OFF";
  if (input.dockerfilePath || input.baseDirectory || input.gitSubmodules || input.gitLfs || commit) {
    throw new BadRequestException(`${NO_REPOSITORY}: a Dockerfile path, base directory, submodules, Git LFS and SOURCE_COMMIT do not apply`);
  }
}
