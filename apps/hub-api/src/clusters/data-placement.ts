import type { HostMount } from "../deploy/deploy-script";

/** A `-v`, `--volume` or `--mount` in an app's free-form Docker options. */
const MOUNT_OPTION = /(^|\s)(-v\S*|--volume(=|\s)|--mount(=|\s))/;

/** Does the app use folders of its server (host mounts, or a mount in its Docker options)? A swarm service gets none of them: the app would
 *  write into its container instead, and lose it with the next deploy. */
export function usesServerFolders(app: { hostMounts?: unknown; dockerOptions?: string | null }): boolean {
  return (Array.isArray(app.hostMounts) && (app.hostMounts as HostMount[]).length > 0) || MOUNT_OPTION.test(app.dockerOptions ?? "");
}

export const SERVER_FOLDERS_REFUSAL =
  "this app uses folders of its server (host mounts or a mount in its Docker options), and a cluster does not mount them: what the app writes there would be lost with the next deploy. Move that data to a volume of the app, remove the mounts, then add it to the cluster";
