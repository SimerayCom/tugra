// e2e global setup: the registration gate closes self-service signups once the instance is initialized,
// but the shared e2e database + a single InstanceSettings row means the first `POST /auth/register` would
// otherwise gate every later register across the whole suite. Open registration once, up front, so the
// existing multi-user specs keep working. (Plain JS so no ts-jest transform is needed for globalSetup.)
const { PrismaClient } = require("@prisma/client");
const { openLanes } = require("./e2e-lanes");

module.exports = async (globalConfig) => {
  const prisma = new PrismaClient();
  try {
    await prisma.instanceSettings.upsert({
      where: { id: "singleton" },
      create: { id: "singleton", initializedAt: new Date(), allowRegistration: true },
      update: { allowRegistration: true },
    });
  } finally {
    await prisma.$disconnect();
  }
  // The copies are made after the row above exists and after this connection is closed (a template must not be in use).
  const workers = globalConfig.maxWorkers;
  if (workers > 1) {
    if (workers > 13) throw new Error("the e2e suite has databases for at most 13 workers");
    await openLanes(process.env.DATABASE_URL, workers);
    process.env.E2E_LANES = String(workers); // the workers inherit it
  }
};
