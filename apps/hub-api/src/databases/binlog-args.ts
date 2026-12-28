/** Keeps one binary log small enough to upload within a shipper tick. */
const MAX_BINLOG_SIZE = "128M";

/** Server arguments of a MySQL / MariaDB PITR database. The basename is fixed: the default one follows the host name, which changes with every recreate. */
export function binlogServerArgs(): string {
  return `--server-id=1 --log-bin=binlog --binlog-format=ROW --max-binlog-size=${MAX_BINLOG_SIZE}`;
}
