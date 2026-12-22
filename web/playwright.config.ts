import { defineConfig } from "@playwright/test";

// Its own ports, so that it can run next to `pnpm dev` from another clone.
const { RPC_PORT = "18545", API_PORT = "14000", WEB_PORT = "13000" } = process.env;
const ports = { RPC_PORT, API_PORT, WEB_PORT };

export default defineConfig({
  testDir: "e2e",
  // Every test uses the same demo account on the same chain, one after the other.
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${ports.WEB_PORT}`,
    // Set PW_CHANNEL=chrome to use the Chrome you already have.
    channel: process.env.PW_CHANNEL,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node ../scripts/dev.ts",
    url: `http://localhost:${ports.WEB_PORT}/api/config`,
    env: ports,
    timeout: 90_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
