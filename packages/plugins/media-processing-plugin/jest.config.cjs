/** @type {import('jest').Config} */
module.exports = {
  ...require("../../../jest.config.base.cjs"),
  // sharp's first load can take several seconds on a busy CI runner.
  testTimeout: 30_000,
};
