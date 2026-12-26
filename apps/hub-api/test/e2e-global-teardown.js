const { closeLanes } = require("./e2e-lanes");

module.exports = async () => {
  if (process.env.E2E_LANES) await closeLanes(process.env.DATABASE_URL, Number(process.env.E2E_LANES));
};
