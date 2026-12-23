import { HttpException, Logger, ServiceUnavailableException } from "@nestjs/common";

/** How the servers get there: enrolled with an install command, created at a cloud provider, or moved in from another team. */
export type ServerAdmissionSource = "enroll" | "provider" | "transfer";

export interface ServerAdmissionRequest {
  userId: string;
  teamId: string;
  /** How many servers the team gets with this request. */
  count: number;
  source: ServerAdmissionSource;
}

/**
 * Asked before servers are added to a team. Nothing in this repository provides one, so every server is admitted. A build
 * that wants a say provides this token from a `@Global()` module.
 *
 * To refuse, throw an HttpException: it reaches the caller as it is. Any other error refuses too (503), so an answer that
 * could not be had never counts as a yes. The question comes after the permission check and before anything is written;
 * being asked is not a promise that the server gets made.
 */
export interface ServerAdmission {
  beforeAdd(request: ServerAdmissionRequest): Promise<void>;
}
export const SERVER_ADMISSION = "SERVER_ADMISSION";

const logger = new Logger("ServerAdmission");

export async function askAdmission(admission: ServerAdmission | undefined, request: ServerAdmissionRequest): Promise<void> {
  if (!admission) return;
  try {
    await admission.beforeAdd(request);
  } catch (e) {
    if (e instanceof HttpException) throw e;
    logger.error(`could not ask whether team ${request.teamId} may add a server: ${(e as Error)?.message ?? e}`);
    throw new ServiceUnavailableException("could not check whether a server can be added, try again shortly");
  }
}
