/**
 * Where a container's log may go when a team member writes the setting. The other drivers of Docker (syslog, splunk, fluentd, gelf, awslogs, ...)
 * make the DAEMON connect: from the host's network, to any address, and for the cloud ones with the host's own identity. Only the drivers that
 * keep the log on the server are a member's to choose; the instance owner's per-app opt-in lifts it. Logs are sent elsewhere with a log drain.
 */
const LOCAL_DRIVERS: ReadonlySet<string> = new Set(["json-file", "local", "journald", "none"]);
const LOCAL_OPTIONS: ReadonlySet<string> = new Set(["max-size", "max-file", "compress", "mode", "max-buffer-size", "labels", "labels-regex", "env", "env-regex", "tag"]);

const WHY = "only json-file, local, journald and none are accepted: another driver sends the logs from the server itself; use a log drain, or ask the instance owner to allow it for this app";

/** What is wrong with a log driver a member chose, or null. */
export const logDriverProblem = (driver: string): string | null => (LOCAL_DRIVERS.has(driver.trim()) ? null : `log driver (${WHY})`);

/** What is wrong with the NAME of a log option, or null: an option of another driver only works when the server's default is that driver. */
export const logOptionProblem = (name: string): string | null => (LOCAL_OPTIONS.has(name.trim()) ? null : `log option that is not one of the local log drivers (${WHY})`);
