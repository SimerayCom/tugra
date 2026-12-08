/** The timeouts of the control calls a backup or restore script makes (listings, manifest reads, database-exists checks, liveness probes, the manifest upload). */

/** How long one control call may take before it counts as failed, and how long a stuck one is given to die before SIGKILL. */
export const CONTROL_CALL_SEC = 30;
export const CONTROL_KILL_GRACE_SEC = 5;

/** Defines `__t30` and `__t120` (`timeout -k <grace> <seconds>` prefixes for control calls, empty where `timeout` is missing). */
export const CONTROL_TIMEOUT_LINE = `command -v timeout >/dev/null 2>&1 && { __t30="timeout -k ${CONTROL_KILL_GRACE_SEC} ${CONTROL_CALL_SEC}"; __t120="timeout -k ${CONTROL_KILL_GRACE_SEC} 120"; } || { __t30=""; __t120=""; }`;
