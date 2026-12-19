import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ fallback: "index.html" }),
      paths: { relative: false },
      preprocess: vitePreprocess(),
    }),
  ],
  server: {
    proxy: {
      "/api": "http://localhost:8787",
      "/v1": "http://localhost:8787",
      "/openapi.json": "http://localhost:8787",
      "/docs": "http://localhost:8787",
      "/health": "http://localhost:8787",
    },
  },
});
