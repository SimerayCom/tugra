// Points this worker at its own databases (see e2e-lanes.js). Does nothing when the suite runs with one worker.
const { lane, withLimit, withName } = require("./e2e-lanes");

const id = Number(process.env.JEST_WORKER_ID);
if (process.env.E2E_LANES && !process.env.E2E_LANE) {
  if (!(id >= 1 && id <= Number(process.env.E2E_LANES))) throw new Error(`worker ${process.env.JEST_WORKER_ID} has no database`);
  process.env.DATABASE_URL = withLimit(lane(process.env.DATABASE_URL, id), Number(process.env.E2E_LANES));
  // Redis has 16 databases; 0 and 14 (TEST_REDIS_URL) stay free
  if (process.env.REDIS_URL) process.env.REDIS_URL = withName(process.env.REDIS_URL, String(id));
  process.env.E2E_LANE = String(id);
}
