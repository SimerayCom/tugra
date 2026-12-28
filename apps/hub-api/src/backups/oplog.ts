/**
 * Point-in-time recovery for MongoDB: pure builders, the oplog counterpart of the Postgres WAL and MySQL binary log scripts.
 *
 * A PITR database runs as a one-node replica set, so every change is written to the oplog. The shipper dumps finished slices of it
 * by timestamp range `(from, to]` and stores them under the same per-database namespace as the WAL (gzip, encryption). A slice is
 * named `oplog.<from>.<from ordinal>.<to>.<to ordinal>`, all zero padded, so names sort by time and one slice continues another
 * exactly when its `from` is the other's `to`. A base backup is a full `mongodump --oplog` with the oplog timestamp read just before
 * it. A restore loads that dump into a NEW standalone database and replays the entries after that timestamp up to the chosen moment.
 *
 * The oplog is a capped collection. A slice whose start is no longer in it cannot be trusted: the chain then ends and a new base
 * starts the next one.
 *
 * The root login is read from the container's own environment: the password is never written into a script or put on an argument list.
 */
import { dbContainerName, walRestoreHostDir, type DbSpec } from "../databases/database-script";
import { MONGO_REPL_SET } from "../databases/mongo-replset";
import { buildDumpUploadScript, decodeChain, storedObjectSourceCmd } from "./backup-script";
import { baseNs } from "./base-backup-script";
import { DONE_MARK, FAILED_MARK, REPLAY_APPLIED_LINE } from "./binlog";
import { MC_INSTALL, type DestinationSpec } from "./destination";
import { sftpNotSupported } from "./destination-key-error";
import { gpgKeyExport } from "./gpg-key";
import { buildWalDeleteScript, type BaseCandidate, type BasePick, type WalObject } from "./pitr-restore-script";
import { walNs, walObjectName } from "./wal-ship-script";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export interface OplogTs {
  t: number;
  i: number;
}

export const compareTs = (a: OplogTs, b: OplogTs): number => a.t - b.t || a.i - b.i;

/** How much of the oplog one slice covers at most, so a long backlog is stored in bounded pieces. */
export const OPLOG_SLICE_SEC = 900;
/** Slices stored per shipper tick. */
export const OPLOG_SHIP_BATCH = 8;
/** The newest seconds stay for the next tick: an earlier write may still be committing. */
export const OPLOG_SETTLE_SEC = 10;

const pad = (n: number) => String(Math.floor(n)).padStart(10, "0");
const SLICE_NAME = /^oplog\.(\d{10})\.(\d{10})\.(\d{10})\.(\d{10})$/;

export function oplogSliceName(from: OplogTs, to: OplogTs): string {
  return `oplog.${pad(from.t)}.${pad(from.i)}.${pad(to.t)}.${pad(to.i)}`;
}

/** Sorts before every slice that starts at or after `ts`: the cursor of a listing and the cutoff of retention. */
export function oplogNamePrefix(ts: OplogTs): string {
  return `oplog.${pad(ts.t)}.${pad(ts.i)}`;
}

export function parseSliceName(name: string): { from: OplogTs; to: OplogTs } | null {
  const m = SLICE_NAME.exec(name);
  return m ? { from: { t: Number(m[1]), i: Number(m[2]) }, to: { t: Number(m[3]), i: Number(m[4]) } } : null;
}

export const isOplogName = (name: string): boolean => SLICE_NAME.test(name);

/** For a slice the time that counts is the one its changes reach, not the upload time. */
export function oplogClosedObjects(objects: ReadonlyArray<WalObject>): WalObject[] {
  return objects.flatMap((o) => {
    const s = parseSliceName(o.name);
    return s ? [{ ...o, mtime: new Date(s.to.t * 1000) }] : [];
  });
}

/** The anchor of a base backup, stored in BaseBackup.startLsn as `<seconds>:<ordinal>`. */
export function splitOplogAnchor(anchor: string | null | undefined): OplogTs | null {
  const m = /^(\d{1,10}):(\d{1,10})$/.exec(anchor ?? "");
  return m ? { t: Number(m[1]), i: Number(m[2]) } : null;
}

export function parseOplogAnchor(output: string): string | null {
  const m = /TUGRA_MONGO_ANCHOR (\d{1,10}):(\d{1,10})/.exec(output);
  return m ? `${m[1]}:${m[2]}` : null;
}

// ── in-container shell ──

/** `$1` is the JavaScript. It holds no secret: it reads the login from the environment itself. */
const SHELL = `m=mongosh; command -v mongosh >/dev/null 2>&1 || m=mongo; `;
const RUN_JS = `"$m" --quiet --norc --eval "$1"`;
const AUTH_JS = `var env=function(n){return typeof process!=="undefined"?process.env[n]:_getEnv(n)};var a=db.getSiblingDB("admin");a.auth(env("MONGO_INITDB_ROOT_USERNAME"),env("MONGO_INITDB_ROOT_PASSWORD"));`;
/** `run` returns the reply instead of throwing; `T` reads a timestamp; `first` / `last` are the ends of the oplog. */
const HELPERS_JS =
  `var run=function(c){try{return a.adminCommand(c)}catch(e){return {ok:0,code:e.code}}};` +
  `var T=function(x){return x.t!==undefined?{t:Number(x.t),i:Number(x.i)}:{t:x.getHighBits(),i:x.getLowBits()}};` +
  `var end=function(d){var r=db.getSiblingDB("local").oplog.rs.find({},{ts:1}).sort({$natural:d}).limit(1).toArray()[0];if(!r)quit(48);return T(r.ts)};`;

/** A 0600 tools config file with the password, removed on exit: mongodump and mongorestore never see it as an argument. */
const TOOL_CONFIG = String.raw`f=$(mktemp) && chmod 600 "$f" || exit 1; trap 'rm -f "$f" "$e"' EXIT; { printf 'password: "'; printf '%s' "$MONGO_INITDB_ROOT_PASSWORD" | sed 's/[\\"]/\\&/g' | tr -d '\n'; printf '"\n'; } > "$f" || exit 1; `;
const TOOL_LOGIN = `--config "$f" --username "$MONGO_INITDB_ROOT_USERNAME" --authenticationDatabase admin`;

const WAIT_READY = `i=0; until "$m" --quiet --norc --eval 'db.adminCommand({ping:1})' >/dev/null 2>&1; do i=$((i+1)); [ $i -ge 60 ] && { echo "tugra: the database is not ready" >&2; exit 43; }; sleep 1; done; `;

/** A new database first runs a private server while it creates the login: only once mongod is the container's own process is it the real one. */
const WAIT_STARTED = `i=0; until [ "$(cat /proc/1/comm 2>/dev/null)" = mongod ]; do i=$((i+1)); [ $i -ge 120 ] && { echo "tugra: the database is not ready" >&2; exit 43; }; sleep 1; done; `;

const exec = (container: string, body: string, args: ReadonlyArray<string>, stdin = false): string =>
  `docker exec ${stdin ? "-i " : ""}${container} sh -c ${shq(body)} tugra-pitr ${args.map(shq).join(" ")}`.trim();

// ── enabling ──

/** Read-only checks on the RUNNING database, before anything is restarted. */
export function buildMongoPreflightScript(db: DbSpec): string {
  const js =
    AUTH_JS +
    HELPERS_JS +
    `var h=run({hello:1});if(h.ok!==1)h=run({isMaster:1});if(h.ok!==1)quit(43);if(h.setName||h.msg==="isdbgrid")quit(44);` +
    `var o=run({getCmdLineOpts:1});if(o.ok!==1)quit(43);var p=o.parsed||{};` +
    `if((p.replication&&(p.replication.replSet||p.replication.replSetName))||(p.sharding&&p.sharding.clusterRole))quit(44);` +
    // a data directory that was once a member of another set keeps that set's configuration
    `var c=db.getSiblingDB("local").system.replset.findOne();if(c&&c._id!=="${MONGO_REPL_SET}")quit(44);` +
    `if(((p.storage||{}).dbPath||"/data/db")!=="/data/db")quit(45);`;
  const body =
    SHELL +
    `command -v mongodump >/dev/null 2>&1 || exit 41; mongorestore --help 2>&1 | grep -q -- --oplogReplay || exit 41; ` +
    `command -v docker-entrypoint.sh >/dev/null 2>&1 && id mongodb >/dev/null 2>&1 || exit 42; ` +
    WAIT_READY +
    `${RUN_JS} && echo "TUGRA_MONGO_PREFLIGHT ok"`;
  return exec(dbContainerName(db), body, [js]);
}

/**
 * After the restart: start the replica set under the container's own name (the name apps on the database network connect to), or
 * correct the name when the data came with another one, then wait until the node accepts writes. A standalone server also says it
 * accepts writes and may still hold an old oplog, so only the primary of our own set passes.
 */
export function buildMongoVerifyScript(db: DbSpec): string {
  const host = `${dbContainerName(db)}:${db.port}`;
  const js =
    AUTH_JS +
    HELPERS_JS +
    `var H="${host}";var s=run({replSetGetStatus:1});` +
    `if(s.ok!==1&&s.code===94){if(run({replSetInitiate:{_id:"${MONGO_REPL_SET}",members:[{_id:0,host:H}]}}).ok!==1)quit(48)}` +
    `else{var c=run({replSetGetConfig:1});if(c.ok===1&&c.config.members[0].host!==H){var n=c.config;n.members[0].host=H;n.version++;if(run({replSetReconfig:n,force:true}).ok!==1)quit(48)}}` +
    `var ok=false;for(var k=0;k<60&&!ok;k++){var h=run({hello:1});if(h.ok!==1)h=run({isMaster:1});ok=h.setName==="${MONGO_REPL_SET}"&&!!(h.isWritablePrimary||h.ismaster);if(!ok)sleep(1000)}if(!ok)quit(47);` +
    `var l=end(-1);print("TUGRA_MONGO_VERIFY ok ts="+l.t+":"+l.i);`;
  return exec(dbContainerName(db), SHELL + WAIT_READY + RUN_JS, [js]);
}

export function parseMongoVerify(output: string): { wal: string } | null {
  const m = /^TUGRA_MONGO_VERIFY ok ts=(\d+:\d+)\s*$/m.exec(output);
  return m ? { wal: m[1] } : null;
}

export function mongoExitHint(exitCode: number | null): string {
  const table: Record<number, string> = {
    41: "This database image does not ship mongodump and a mongorestore that can replay the oplog.",
    42: "This database image is not laid out like the official mongo image, so the replica set cannot be set up.",
    43: "The database did not answer the root login.",
    44: "This database is already part of a replica set or a cluster; point-in-time recovery only takes a standalone server.",
    45: "The data directory is not /data/db.",
    47: "The replica set did not become writable.",
    48: "The replica set could not be started.",
  };
  return table[exitCode ?? -1] ?? `The check failed (exit ${exitCode ?? "?"}).`;
}

// ── shipping ──

/** The first and the last entry the oplog holds now. */
export function buildOplogStatusScript(db: { id: string }): string {
  const js = AUTH_JS + HELPERS_JS + `var f=end(1),l=end(-1);print("TUGRA_OPLOG_STATUS first="+f.t+":"+f.i+" last="+l.t+":"+l.i);`;
  return exec(dbContainerName(db), SHELL + RUN_JS, [js]);
}

export function parseOplogStatus(output: string): { first: OplogTs; last: OplogTs } | null {
  const m = /^TUGRA_OPLOG_STATUS first=(\d+):(\d+) last=(\d+):(\d+)\s*$/m.exec(output);
  return m ? { first: { t: Number(m[1]), i: Number(m[2]) }, last: { t: Number(m[3]), i: Number(m[4]) } } : null;
}

export interface OplogRange {
  from: OplogTs;
  to: OplogTs;
}

/**
 * Where the next slices start. The stored chain goes on while the oplog still holds its end. Otherwise (no chain yet, a chain from
 * before recovery was last enabled, or a rolled over oplog) a new one starts at the oldest base the oplog still reaches back to.
 * `gap` = there are bases, but changes after all of them are lost: only a new base helps.
 */
export function oplogResume(cursor: OplogTs | null, anchors: ReadonlyArray<OplogTs>, first: OplogTs): { from: OplogTs | null; gap: boolean } {
  if (anchors.length === 0) return { from: null, gap: false };
  const sorted = [...anchors].sort(compareTs);
  // a chain that ends before the oldest base of this enable may miss what was written while recovery was off
  const chain = cursor && compareTs(cursor, sorted[0]) >= 0 ? cursor : null;
  if (chain && compareTs(chain, first) >= 0) return { from: chain, gap: false };
  const from = sorted.find((a) => compareTs(a, first) >= 0 && (!chain || compareTs(a, chain) > 0)) ?? null;
  return { from, gap: from === null };
}

export function oplogRanges(from: OplogTs, last: OplogTs, max = OPLOG_SHIP_BATCH): OplogRange[] {
  const upper: OplogTs = { t: last.t - OPLOG_SETTLE_SEC, i: 0 };
  const out: OplogRange[] = [];
  let cur = from;
  while (out.length < max && compareTs(upper, cur) > 0) {
    const step: OplogTs = { t: cur.t + OPLOG_SLICE_SEC, i: 0 };
    const to = compareTs(step, upper) < 0 ? step : upper;
    out.push({ from: cur, to });
    cur = to;
  }
  return out;
}

const tsJson = (ts: OplogTs) => `{"$timestamp":{"t":${Math.floor(ts.t)},"i":${Math.floor(ts.i)}}}`;

/**
 * Dump and store the ranges in order. After each dump the oplog must still hold the start of the range, else the slice is incomplete.
 * A slice that failed is removed from the store (a cut upload must not pass for a link of the chain) and the batch stops.
 */
export function buildOplogShipScript(db: { id: string }, ranges: ReadonlyArray<OplogRange>, dest: DestinationSpec): string {
  if (dest.type === "SFTP") throw sftpNotSupported("point-in-time recovery");
  const c = dbContainerName(db);
  return ranges
    .map(({ from, to }) => {
      const name = oplogSliceName(from, to);
      const query = `{"ts":{"$gt":${tsJson(from)},"$lte":${tsJson(to)}}}`;
      const held =
        AUTH_JS +
        HELPERS_JS +
        `var f=end(1);if(f.t>${Math.floor(from.t)}||(f.t===${Math.floor(from.t)}&&f.i>${Math.floor(from.i)}))quit(3);`;
      const body =
        SHELL +
        TOOL_CONFIG +
        `mongodump ${TOOL_LOGIN} --quiet --db local --collection oplog.rs --query "$1" --out=- || exit 1; ` +
        `"$m" --quiet --norc --eval "$2" >&2 || exit 3`;
      const upload = buildDumpUploadScript(exec(c, body, [query, held]), walNs(db.id), walObjectName(name, dest), dest, null, {
        atomicLocal: true,
        quiet: true,
        size: false,
      });
      return [
        `(`,
        upload,
        `) >/dev/null`,
        `rc=$?`,
        `if [ "$rc" -eq 0 ]; then`,
        `  echo "TUGRA_WAL_OK ${name}"`,
        `else`,
        `  (`,
        buildWalDeleteScript(db.id, [name], dest, isOplogName),
        `  ) >/dev/null 2>&1`,
        `  echo "TUGRA_WAL_FAIL ${name}"`,
        `  exit 1`,
        `fi`,
      ].join("\n");
    })
    .join("\n");
}

// ── base backup ──

export function mongoBaseFilename(ts: string, dest: DestinationSpec): string {
  return `${ts}.basebackup.archive.gz${dest.encryption.enabled ? ".gpg" : ""}`;
}

/** A full dump of the server with the oplog written during it. The anchor is read first and printed to stderr. */
export function buildMongoBaseScript(db: DbSpec, filename: string, dest: DestinationSpec, sizeNonce?: string): string {
  if (dest.type === "SFTP") throw sftpNotSupported("point-in-time recovery");
  const anchor =
    AUTH_JS +
    HELPERS_JS +
    // never before the first entry: a replica set started seconds ago has nothing older
    `var f=end(1),l=end(-1);var x={t:l.t-${OPLOG_SETTLE_SEC},i:0};if(x.t<f.t||(x.t===f.t&&x.i<f.i))x=f;print("TUGRA_MONGO_ANCHOR "+x.t+":"+x.i);`;
  const body = SHELL + TOOL_CONFIG + `${RUN_JS} >&2 || exit 1; mongodump ${TOOL_LOGIN} --quiet --oplog --archive`;
  return buildDumpUploadScript(exec(dbContainerName(db), body, [anchor]), baseNs(db.id), filename, dest, null, { sizeNonce, verifyStored: false });
}

// ── window ──

/** Per base: the slices from the one that holds its anchor on, each starting where the previous one ends. */
export function oplogIntervals(bases: ReadonlyArray<BaseCandidate>, objects: ReadonlyArray<WalObject>, max: number): BasePick[] {
  const slices = objects.flatMap((o) => {
    const s = parseSliceName(o.name);
    return s ? [{ ...s, object: o }] : [];
  });
  // of two slices with the same start the longer one is kept
  const byFrom = new Map<string, (typeof slices)[number]>();
  for (const s of slices) {
    const key = oplogNamePrefix(s.from);
    const seen = byFrom.get(key);
    if (!seen || compareTs(s.to, seen.to) > 0) byFrom.set(key, s);
  }
  const out: BasePick[] = [];
  for (const b of bases) {
    const anchor = splitOplogAnchor(b.startLsn);
    if (!anchor || !b.completedAt) continue;
    let cur = slices
      .filter((s) => compareTs(s.from, anchor) <= 0 && compareTs(anchor, s.to) < 0)
      .sort((x, y) => compareTs(y.to, x.to))[0];
    const run: WalObject[] = [];
    while (cur && run.length < max) {
      run.push(cur.object);
      cur = byFrom.get(oplogNamePrefix(cur.to))!;
    }
    if (run.length === 0) continue;
    const reach = run[run.length - 1].mtime;
    if (reach < b.completedAt) continue;
    out.push({ base: b, startSeg: run[0].name, run, reach });
  }
  return out;
}

// ── retention ──

/** Slices that end at or before the anchor of the oldest kept base. Null when an anchor is missing: keep everything. */
export function oplogGcPlan(anchors: ReadonlyArray<string | null>): { cutoff: string; candidates: (objects: ReadonlyArray<{ name: string }>) => string[] } | null {
  const parsed = anchors.map(splitOplogAnchor);
  if (parsed.length === 0 || parsed.some((a) => a === null)) return null;
  const min = (parsed as OplogTs[]).sort(compareTs)[0];
  return {
    cutoff: oplogNamePrefix(min),
    candidates: (objects) =>
      objects
        .map((o) => o.name)
        .filter((n) => {
          const s = parseSliceName(n);
          return !!s && compareTs(s.to, min) <= 0;
        })
        .sort(),
  };
}

// ── restore ──

/** Temporary role: replaying the oplog needs more than the root role grants. */
const ROLE = "tugraPitrReplay";
const GRANT_JS =
  AUTH_JS +
  `try{a.createRole({role:"${ROLE}",privileges:[{resource:{anyResource:true},actions:["anyAction"]}],roles:[]})}catch(e){}a.grantRolesToUser(env("MONGO_INITDB_ROOT_USERNAME"),["${ROLE}"]);`;
const REVOKE_JS = AUTH_JS + `try{a.revokeRolesFromUser(env("MONGO_INITDB_ROOT_USERNAME"),["${ROLE}"])}catch(e){}try{a.dropRole("${ROLE}")}catch(e){}`;
const REPLAY_DIR = "/tmp/tugra-oplog";

/** What mongorestore says can quote documents: it stays in a file inside the container and only fixed lines come out. */
const restoreRun = (args: string): string =>
  `e=$(mktemp) || exit 1; mongorestore ${TOOL_LOGIN} ${args} > "$e" 2>&1 || { echo "tugra: mongorestore failed" >&2; exit 4; }; ` +
  `if grep -Eq '[1-9][0-9]* document\\(s\\) failed' "$e"; then echo "tugra: some documents could not be restored" >&2; exit 5; fi`;

/**
 * Reads `od -v -An -tu1` of a BSON file of oplog entries and prints the byte offset of the first entry after `t`:`i`, or the length
 * of the file when there is none. It walks the fields of each entry up to `ts` and fails on anything it does not know.
 */
const SKIP_AWK =
  `BEGIN{split("1 8 7 12 8 1 9 8 10 0 16 4 17 8 18 8 19 16",a," ");for(k=1;k<18;k+=2)size[a[k]]=a[k+1]}` +
  `function le(o){return b[o]+256*(b[o+1]+256*(b[o+2]+256*b[o+3]))}` +
  `{for(f=1;f<=NF;f++){c=$f+0;pos++;` +
  // 0 entry length, 1 field type, 2 field name, 3 value to skip, 4 value length, 5 the timestamp, 6 rest of the entry
  `if(s==0){b[n++]=c;if(n==4){len=le(0);s=1}}` +
  `else if(s==1){if(c==0){bad=1;exit}type=c;name="";s=2}` +
  `else if(s==2){if(c!=0){name=name "," c}else{n=0;` +
  `if(name==",116,115"&&type==17)s=5;` +
  `else if(type>=2&&type<=5)s=4;` +
  `else if(type in size){skip=size[type];s=skip?3:1}` +
  `else{bad=1;exit}}}` +
  `else if(s==3){if(--skip==0)s=1}` +
  `else if(s==4){b[n++]=c;if(n==4){skip=le(0);if(type==3||type==4)skip-=4;if(type==5)skip+=1;n=0;s=skip?3:1}}` +
  `else if(s==5){b[n++]=c;if(n==8){if(le(4)>t||(le(4)==t&&le(0)>i)){found=1;exit}n=0;s=6}}` +
  `else if(pos==start+len){start=pos;n=0;s=0}}}` +
  `END{if(bad)exit 2;if(found){printf "%.0f\\n",start}else{if(s!=0||n!=0)exit 2;printf "%.0f\\n",pos}}`;

/** Write the entries of the slice `file` that come after `anchor` to `out`: the base dump already holds what came before. */
export function oplogTailCommand(file: string, anchor: OplogTs, out: string): string {
  return (
    `skip=$(od -v -An -tu1 ${file} | awk -v t=${Math.floor(anchor.t)} -v i=${Math.floor(anchor.i)} ${shq(SKIP_AWK)}) || exit 1; ` +
    `[ -n "$skip" ] || exit 1; tail -c +$((skip + 1)) ${file} > ${out} || exit 1; `
  );
}

/**
 * Load the base dump into the new (running, empty) database, then replay the staged slices from the base's anchor up to the target
 * (that second excluded). The first slice starts before the anchor, and replaying older entries over a newer dump is not safe.
 */
export function buildMongoApplyScript(input: {
  target: DbSpec;
  srcId: string;
  baseFilename: string;
  dest: DestinationSpec;
  files: ReadonlyArray<string>;
  anchor: OplogTs;
  targetTime: Date;
}): string {
  const { target, srcId, baseFilename, dest, files, anchor, targetTime } = input;
  if (dest.type === "SFTP") throw sftpNotSupported("point-in-time recovery");
  for (const f of files) if (!isOplogName(f)) throw new Error(`refusing to replay an invalid oplog slice name: ${f}`);
  const c = dbContainerName(target);
  const load = decodeChain(dest, storedObjectSourceCmd(dest, baseNs(srcId), baseFilename), { gzip: true });
  const limit = `${Math.floor(targetTime.getTime() / 1000)}:0`;
  const replay =
    TOOL_CONFIG +
    `cd ${REPLAY_DIR} && mkdir -p replay || exit 1; L="$1"; shift; ` +
    oplogTailCommand(`"$1"`, anchor, "replay/oplog.bson") +
    `shift; for n in "$@"; do cat "$n" >> replay/oplog.bson || exit 1; done; ` +
    restoreRun(`--oplogReplay --oplogLimit "$L" --dir replay`) +
    `; cd / && rm -rf ${REPLAY_DIR}`;
  const lines = ["set -e", "set -o pipefail", `trap 'rc=$?; [ "$rc" -eq 0 ] || docker exec ${c} touch ${FAILED_MARK} >/dev/null 2>&1' EXIT`];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  if (dest.type === "S3" && dest.s3) lines.push(MC_INSTALL);
  lines.push(
    exec(c, SHELL + WAIT_STARTED + WAIT_READY + RUN_JS, [GRANT_JS]),
    `${load} | ${exec(c, TOOL_CONFIG + restoreRun("--archive --oplogReplay"), [], true)}`,
    `docker cp ${walRestoreHostDir(target.id)}/. ${c}:${REPLAY_DIR}`,
    exec(c, replay, [limit, ...files]),
    exec(c, SHELL + RUN_JS, [REVOKE_JS]),
    `docker exec ${c} touch ${DONE_MARK}`,
    `echo "${REPLAY_APPLIED_LINE}"`,
  );
  return lines.join("\n");
}
