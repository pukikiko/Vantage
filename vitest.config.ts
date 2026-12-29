import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import {
  TEST_PASSWORD,
  TEST_SESSION_SECRET,
  TEST_SIGNING_SECRET,
  TEST_SOLVER_TOKEN,
  UPSTREAM_ORIGIN,
} from "./test/constants.ts";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          ADMIN_PASSWORD: TEST_PASSWORD,
          SESSION_SECRET: TEST_SESSION_SECRET,
          SIGNING_SECRET: TEST_SIGNING_SECRET,
          ALLOW_PRIVATE_HOSTS: "true",
          PROBE_URL: `${UPSTREAM_ORIGIN}/trace`,
          DADDYLIVE_SOLVER_URL: `${UPSTREAM_ORIGIN}/__solver`,
          DADDYLIVE_SOLVER_TOKEN: TEST_SOLVER_TOKEN,
        },
      },
    }),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
