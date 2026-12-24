import { defineConfig, devices } from "@playwright/test";

const port = process.env.RSS_FEED_READER_TEST_PORT ?? "4189";
const url = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./e2e",
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: Boolean(process.env.CI),
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: url,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        channel: process.env.RSS_FEED_READER_BROWSER_CHANNEL,
      },
    },
  ],
  webServer: {
    command: `node node_modules/vite/bin/vite.js preview --bypass-lock --host 127.0.0.1 --port ${port} --strictPort`,
    url,
    reuseExistingServer: !process.env.CI,
  },
});
