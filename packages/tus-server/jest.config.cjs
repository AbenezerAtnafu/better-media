/** @type {import('jest').Config} */
module.exports = {
  ...require("../../jest.config.base.cjs"),
  transform: {
    "^.+\\.ts$": "ts-jest",
    "^.+\\.m?js$": "<rootDir>/jest.esm-transform.cjs",
  },
  transformIgnorePatterns: ["node_modules/(?!(\\.pnpm/[^/]+/node_modules/)?(@tus|srvx)/)"],
  testTimeout: 30_000,
};
