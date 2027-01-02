import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:42871";
const vite = "node node_modules/vite/bin/vite.js";
const app = "test/browser/execution --base /test/browser/execution/";
export default defineConfig({
  testDir: "./test/browser/execution",
  outputDir: "./target/playwright-execution",
  testMatch: "**/*.spec.ts",
  workers: 2,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  use: { baseURL, headless: true, trace: "off" },
  projects: (["chromium", "firefox", "webkit"] as const).map((browserName) => ({ name: browserName, use: { browserName } })),
  webServer: {
    command: `${vite} build ${app} && ${vite} preview ${app} --host 127.0.0.1 --port 42871 --strictPort`,
    url: baseURL + "/test/browser/execution/",
    reuseExistingServer: false,
  },
});
