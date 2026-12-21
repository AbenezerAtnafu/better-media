/** @type {import('jest').Config} */
module.exports = {
  ...require("../../../../jest.config.base.cjs"),
  // kysely 0.29 ships ESM only: let ts-jest compile its JS to CommonJS for the tests.
  transform: {
    "^.+\\.ts$": "ts-jest",
    "^.+\\.js$": ["ts-jest", { tsconfig: { allowJs: true }, isolatedModules: true }],
  },
  transformIgnorePatterns: ["node_modules/(?!(\\.pnpm/kysely@[^/]+/node_modules/)?kysely/)"],
};
