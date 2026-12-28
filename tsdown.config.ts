import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node26",
  dts: {
    sourcemap: false,
  },
  clean: true,
  outExtensions: () => ({
    js: ".js",
    dts: ".d.ts",
  }),
});
