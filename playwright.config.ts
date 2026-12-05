import { defineConfig } from "@playwright/test";
import path from "node:path";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60000,
  expect: { timeout: 12000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: "test-results/browser",
  use: {
    baseURL: "http://127.0.0.1:3100",
    browserName: "chromium",
    viewport: { width: 1440, height: 1000 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev -- --port 3100",
    url: "http://127.0.0.1:3100",
    reuseExistingServer: false,
    timeout: 60000,
    env: {
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require=./tests/fixtures/revision-provider.cjs"]
        .filter(Boolean)
        .join(" "),
      OPENROUTER_API_KEY: "playwright-fixture",
      OPENROUTER_MODEL: "openrouter/free",
      APP_MODE: "demo",
      NEXT_PUBLIC_APP_MODE: "demo",
      NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3100",
      SESSION_SECRET: "disposable-e2e-session-secret-not-for-real-users-123456",
      IP_HASH_SECRET: "disposable-e2e-ip-secret-not-for-real-users-123456",
      DEMO_DATA_DIR: path.resolve(`test-results/e2e-data-${Date.now()}`),
      NEXT_DIST_DIR: ".next-e2e",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
