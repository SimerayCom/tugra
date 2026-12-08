/**
 * A build that ran (on this server, a build server or for a swarm service) and exited non-zero. It carries the build's own exit status
 * and output so the deployment record keeps the number (the generic message alone loses it) and the host's markers can be read from the
 * whole output. `message` is what the deploy log shows, as before.
 */
export class BuildFailedError extends Error {
  constructor(
    readonly exitCode: number,
    readonly output: string,
    headline: string,
  ) {
    super(`${headline}\n${output}`);
    this.name = "BuildFailedError";
  }
}
