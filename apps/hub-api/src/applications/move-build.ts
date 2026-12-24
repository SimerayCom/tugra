/**
 * App move: which code a move deploys. Pure helpers shared by the applications service (deploy + pre-build) and
 * unit-tested on their own. A move never changes what an app runs, so a Git app is deployed at the commit it runs
 * NOW (never the branch head), and its image is built on the target BEFORE the source is stopped.
 */

import { isDockerfileApp } from "./dockerfile-app";

/** A commit SHA as the deploy markers record it (7-64 hex: sha1 or sha256 repositories). */
export const MOVE_SHA_RE = /^[0-9a-fA-F]{7,64}$/;

export interface MovePin {
  sha: string;
  message: string | null;
}

export interface MoveBuildPlan {
  /** The app is built from a Git repository (GIT, or a compose stack cloned from Git). */
  git: boolean;
  /** The commit the app currently runs; null = not known (never deployed by Tugra, a legacy row without a commit). */
  pin: MovePin | null;
  /** The image can be built on the target before the freeze (a pinned GIT build that runs on the deploy server itself). */
  prebuild: boolean;
}

interface BuildShape {
  source: string;
  gitUrl?: string | null;
  inlineDockerfile?: string | null;
  composePath?: string | null;
  buildServerId?: string | null;
  clusterId?: string | null;
}

export function isGitSourced(app: BuildShape): boolean {
  return (app.source === "GIT" && !isDockerfileApp(app)) || (app.source === "COMPOSE" && !!app.composePath && !!app.gitUrl);
}

/** Only a plain GIT build is pre-built: a compose stack builds inside `compose up`, and a build server / swarm app does
 *  not build on the deploy server at all. */
export function movePrebuildEligible(app: BuildShape): boolean {
  return app.source === "GIT" && !isDockerfileApp(app) && !app.buildServerId && !app.clusterId;
}

/** The image tag version of the move's pre-built image (`tugra_<appId>:<version>`). Derived from the move id, so a
 *  restarted hub finds the same tag without any extra state. */
export function movePrebuildVersion(moveId: string): string {
  return `mv${moveId}`;
}

/** The tag version of an image a project move builds for a commit BEFORE any of its apps stops (`tugra_<appId>:pre<12 hex>`). Keyed by the
 *  commit, not by a move, so the app's own move finds it without any extra state and only uses it for that exact commit. */
export function stagedPrebuildVersion(sha: string): string | null {
  return MOVE_SHA_RE.test(sha) && sha.length >= 12 ? `pre${sha.slice(0, 12).toLowerCase()}` : null;
}

/** `move:<id>` -> the move id (the forward deploy). `move:<id>:rb` (the rollback's deploy) and anything else -> null. */
export function moveForwardKeyId(key: string | null | undefined): string | null {
  const m = /^move:([A-Za-z0-9]+)$/.exec(key ?? "");
  return m ? m[1] : null;
}
