import { liveBaselineDigest, parseImageRef, parseRecordedDigest } from "./image-update";
import { isLocalExactRef } from "../importer/exact-image";

/**
 * App move: which image an IMAGE app's deploy on the target pulls, pure. A move never changes what an app runs, so the target pulls the
 * digest the app's last good deploy recorded (`repo@sha256:...`), never what the tag points at on the day of the move (a tag moves: the
 * move would silently upgrade the app). Registry credentials are not handled here: the deploy's own private-registry path carries them.
 */

export interface MovePullApp {
  source: string;
  image: string | null;
  clusterId: string | null;
}

/** The newest good deploy of the app: its recorded digest and the image ref it ran with (null for a legacy row that never recorded it). */
export interface MoveLiveImage {
  imageDigest: string | null;
  image: string | null;
}

/** The exact ref the move's deploy pulls, or null when the ordinary pull of the app's image is right (nothing recorded, or nothing to pin). */
export function moveImagePull(app: MovePullApp, live: MoveLiveImage | null): string | null {
  if (app.source !== "IMAGE" || app.clusterId || !app.image || !live?.imageDigest) return null;
  if (isLocalExactRef(app.image)) return null; // already the exact image: it is carried, never pulled
  const configured = parseImageRef(app.image);
  if (!configured || configured.digest !== null) return null; // unparsable, or already pinned to a digest: pulled by it as it is
  const recorded = parseRecordedDigest(live.imageDigest);
  if (!recorded) return null;
  // the digest only counts for the repo and tag the app is configured with today (a later edit has no baseline until its next deploy)
  const baseline = liveBaselineDigest(configured, { digest: live.imageDigest, image: live.image ?? undefined, finishedAt: new Date(0) });
  return baseline === recorded.digest ? live.imageDigest : null;
}
