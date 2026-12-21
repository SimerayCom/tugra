/**
 * A host port set in the new-resource form starts as "This server only" (T004; Ömer, 20 Dec 2026). The panel's choice only: the API and
 * the CLI keep their own default (every address), so a script that creates an app is not changed.
 */
export const NEW_APP_HOST_PORT_LOCAL = true;

/** What the form sends for the host port's bind: "loopback" when a port is set and kept local, else nothing (the API default). */
export function newAppHostPortBind(hostPort: string, local: boolean): "loopback" | undefined {
  return hostPort.trim() !== "" && local ? "loopback" : undefined;
}
