// With more than one worker every worker gets a database of its own, copied from the migrated one, and a Redis database of its own.
// Files in the same worker still run one after another on one database, exactly as they do with a single worker.
const { PrismaClient } = require("@prisma/client");

const nameOf = (url) => decodeURIComponent(new URL(url).pathname.slice(1));
const withName = (url, name) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};
/** Without a limit every worker opens a pool sized by the machine's CPU count, and together they pass the 100 connections of a default Postgres. */
const withLimit = (url, workers) => {
  const u = new URL(url);
  if (!u.searchParams.has("connection_limit")) u.searchParams.set("connection_limit", String(Math.min(10, Math.floor(80 / workers))));
  return u.toString();
};
const lane = (url, id) => withName(url, `${nameOf(url)}_w${id}`);

/** Runs statements that cannot run while connected to the databases they are about. */
async function admin(url, statements) {
  const prisma = new PrismaClient({ datasources: { db: { url: withName(url, "postgres") } } });
  try {
    for (const s of statements) await prisma.$executeRawUnsafe(s);
  } finally {
    await prisma.$disconnect();
  }
}

const drops = (url, count) => Array.from({ length: count }, (_, i) => `DROP DATABASE IF EXISTS "${nameOf(lane(url, i + 1))}" WITH (FORCE)`);

async function openLanes(url, count) {
  const copies = Array.from({ length: count }, (_, i) => `CREATE DATABASE "${nameOf(lane(url, i + 1))}" TEMPLATE "${nameOf(url)}"`);
  await admin(url, [...drops(url, count), ...copies]);
}
const closeLanes = (url, count) => admin(url, drops(url, count));

module.exports = { lane, withLimit, withName, openLanes, closeLanes };
