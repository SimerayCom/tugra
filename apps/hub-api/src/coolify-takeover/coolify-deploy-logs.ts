/**
 * Coolify's stored build logs of some deployments, for a move that keeps the app's deployment history (the owner asked to keep it).
 *
 * The inventory read never carries a log (a log can echo a value: Coolify itself shows it only to a token that may read sensitive fields).
 * This is a separate, narrow read made only with the owner's consent to read values: the same container (`coolify-db`), the same read-only
 * session, one `select` over the deployments named by uuid (each one checked to be a plain id before it is put in the SQL). Each log is
 * base64 on its own line, so no log text can be taken for a marker. A log over the size cap is named as too large and not sent. The answer
 * is parsed in memory and never logged; the hub keeps the visible lines with the app's own values masked (see the import executor).
 */
import { CFY } from "./coolify-read-script";

export const DLOG = { row: "TUGRA_DLOG ", big: "TUGRA_DLOG_BIG ", done: "TUGRA_DLOG_DONE", fail: "TUGRA_DLOG_FAIL" } as const;
/** How large one stored log may be to be read (Coolify keeps the whole JSON list of a build; a few hundred KiB is usual). */
export const DEPLOY_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** How many deployments one read asks for (the hub reads the newest ones of an app in a few small reads). */
export const DEPLOY_LOG_BATCH = 10;
const UUID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The read for these deployments (only plain ids are used; the others are left out). */
export function buildDeployLogScript(deploymentUuids: readonly string[]): string {
  const ids = [...new Set(deploymentUuids.filter((u) => UUID_RE.test(u)))].slice(0, DEPLOY_LOG_BATCH);
  if (!ids.length) return `echo ${DLOG.done}`;
  const list = `array[${ids.map((u) => `'${u}'`).join(",")}]::text[]`;
  const sql = [
    "\\set ON_ERROR_STOP on",
    "begin isolation level repeatable read read only;",
    "select case when octet_length(coalesce(q.logs, '')) > " + DEPLOY_LOG_MAX_BYTES + ` then '${DLOG.big}' || q.deployment_uuid`,
    `  else '${DLOG.row}' || q.deployment_uuid || ' ' || translate(encode(convert_to(coalesce(q.logs, ''), 'UTF8'), 'base64'), E'\\n', '') end`,
    `from public.application_deployment_queues q where q.deployment_uuid = any(${list});`,
    "commit;",
  ].join("\n");
  return [
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    `command -v docker >/dev/null 2>&1 || { echo ${CFY.noDocker}; exit 0; }`,
    `[ "$(docker inspect --format '{{.State.Running}}' coolify-db 2>/dev/null)" = "true" ] || { echo ${DLOG.fail}; exit 0; }`,
    "docker exec -i -e PGOPTIONS=\"-c default_transaction_read_only=on -c statement_timeout=60000\" coolify-db sh -c 'exec psql -X -q -A -t -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\"' 2>/dev/null <<'TUGRA_DLOG_SQL'",
    sql,
    "TUGRA_DLOG_SQL",
    `[ $? -eq 0 ] || { echo ${DLOG.fail}; exit 0; }`,
    `echo ${DLOG.done}`,
    "exit 0",
  ].join("\n");
}

/** The answer: each deployment's raw log text, by uuid. Throws when the read did not finish (a cut answer is no answer). */
export function parseDeployLogs(output: string, asked: readonly string[]): { logs: Map<string, string>; tooLarge: string[] } {
  const lines = output.split("\n").map((l) => l.trim());
  if (!lines.includes(DLOG.done) || lines.includes(DLOG.fail)) throw new Error("deploy log read did not finish");
  const want = new Set(asked);
  const logs = new Map<string, string>();
  const tooLarge: string[] = [];
  for (const line of lines) {
    if (line.startsWith(DLOG.big)) {
      const id = line.slice(DLOG.big.length);
      if (want.has(id)) tooLarge.push(id);
      continue;
    }
    if (!line.startsWith(DLOG.row)) continue;
    const [id, b64 = ""] = line.slice(DLOG.row.length).split(" ");
    if (!want.has(id) || !/^[A-Za-z0-9+/=]*$/.test(b64)) continue;
    logs.set(id, Buffer.from(b64, "base64").toString("utf8"));
  }
  return { logs, tooLarge };
}
