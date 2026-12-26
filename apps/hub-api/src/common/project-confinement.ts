import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Confinement of a call made with a token that is limited to ONE project. While it runs, every membership read answers as if the user were a
 * read-only member who was given that project and nothing else, so each service (which resolves access through the user's memberships) stays
 * inside it, whatever the user may do themselves. `logs`: the token may read logs, which the services guard with the "apps:config" permission;
 * the user has to hold it. Outside such a call nothing changes.
 */
export const projectConfinement = new AsyncLocalStorage<{ projectId: string; logs: boolean }>();

/** True while a call with a project token runs: nobody can write then, whoever the user is. */
export function confinedToProject(): boolean {
  return projectConfinement.getStore() !== undefined;
}
