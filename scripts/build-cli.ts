/**
 * Bundles the gw CLI for Node into the static assets, next to its installer,
 * so https://ai.raygen.dev/install.sh can fetch https://ai.raygen.dev/gw.mjs.
 */
const result = await Bun.build({
  entrypoints: ["cli/gw.ts"],
  target: "node",
  format: "esm",
  banner: "#!/usr/bin/env node",
});
if (!result.success || !result.outputs[0]) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await Bun.write("web/build/gw.mjs", result.outputs[0]);
await Bun.write("web/build/install.sh", Bun.file("cli/install.sh"));
console.log("Built web/build/gw.mjs and web/build/install.sh");
