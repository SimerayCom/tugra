/**
 * The one-node replica set of a MongoDB database with point-in-time recovery on: only a replica set member writes the oplog. With
 * authentication on, mongod asks a replica set for a key file; it is generated once on the host and copied, by a small wrapper, to a
 * place the mongodb user owns (mongod refuses a key file others can read).
 */
export const MONGO_REPL_SET = "tugra-rs";
export const MONGO_KEY_HOST_ROOT = "/etc/tugra/dbrs";
export const MONGO_KEY_CONTAINER_SRC = "/tugra-rs-src";
const MONGO_KEY_CONTAINER_DIR = "/var/lib/tugra-rs";

/** The per-database host dir of the key file. Keyed on the row id, never user input. */
export function mongoKeyHostDir(dbId: string): string {
  return `${MONGO_KEY_HOST_ROOT}/${dbId}`;
}

/** Host-side step: create the key once (kept across recreates). The key goes through a redirect, never an argument. */
export function mongoKeyPrepareScript(dbId: string): string {
  const d = mongoKeyHostDir(dbId);
  return [
    `mkdir -p ${d} && chmod 700 ${d}`,
    `[ -s ${d}/keyfile ] || (umask 077; head -c 756 /dev/urandom | base64 | tr -d '\\n' > ${d}/keyfile)`,
    `[ -s ${d}/keyfile ]`,
  ].join("\n");
}

/** Run instead of the image's default command: install the key, then hand over to the stock entrypoint with the replica set flags. */
export function mongoReplWrapper(): string {
  const d = MONGO_KEY_CONTAINER_DIR;
  return [
    "set -e",
    `mkdir -p ${d}`,
    `cp -f ${MONGO_KEY_CONTAINER_SRC}/keyfile ${d}/keyfile`,
    `chown mongodb:mongodb ${d}/keyfile`,
    `chmod 400 ${d}/keyfile`,
    `exec docker-entrypoint.sh mongod "$@" --replSet ${MONGO_REPL_SET} --keyFile ${d}/keyfile`,
  ].join("; ");
}
