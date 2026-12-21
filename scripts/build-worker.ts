import { aot } from "elysia/plugin/aot/bun";

/**
 * Builds the Worker bundle with Elysia 2's AOT plugin. Route handlers are
 * precompiled at build time because workerd disallows runtime `new Function`.
 */
const result = await Bun.build({
  entrypoints: ["src/worker.ts"],
  outdir: "dist",
  format: "esm",
  target: "browser",
  // Wrangler bundles postgres, picking its Workers build through the workerd
  // condition; that build uses Node.js built-ins, which workerd provides.
  external: ["cloudflare:workers", "postgres"],
  plugins: [aot("src/app.ts", { target: "workerd" })],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`Built ${result.outputs.map((output) => output.path).join(", ")}`);
