import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Every value pinned here, so a `.dev.vars` written for `wrangler dev`
      // (a real token, a local manage site) never reaches the tests.
      miniflare: {
        bindings: {
          GITHUB_TOKEN: "a-token-made-up-for-the-tests",
          ALLOWED_ORIGINS:
            "https://manage.clusterflick.com, http://localhost:3000",
        },
      },
    }),
  ],
});
