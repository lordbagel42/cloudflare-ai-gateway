/**
 * Runs `wrangler dev` with local Hyperdrive pointed at the Neon branch that
 * `neon deploy` (or `neon env pull`) wrote to .env.local, which Bun loads.
 * Hyperdrive pools connections itself, so it gets the direct URL. Without
 * .env.local, wrangler falls back to localConnectionString in wrangler.jsonc.
 */
const url = process.env.DATABASE_URL_UNPOOLED;
const dev = Bun.spawn(["wrangler", "dev", ...Bun.argv.slice(2)], {
  env: {
    ...process.env,
    ...(url
      ? { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: url }
      : {}),
  },
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await dev.exited);
