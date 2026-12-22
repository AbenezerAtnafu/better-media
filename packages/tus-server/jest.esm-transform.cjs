// @tus/* and srvx ship ES modules only (.js and .mjs). Jest runs CommonJS, and ts-jest
// keeps .mjs as ESM, so compile those files to CommonJS with esbuild.
/* global require, module */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { transformSync } = require("esbuild");

module.exports = {
  process(source, filename) {
    const { code, map } = transformSync(source, {
      format: "cjs",
      loader: "js",
      target: "node20",
      sourcemap: "external",
      sourcefile: filename,
    });
    return { code, map };
  },
};
