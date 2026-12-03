import { defineConfig } from "@playwright/test";
import { DEV_PORT, DEV_URL, PREVIEW_PORT, PREVIEW_URL } from "./tests/ports";

// These tests never talk to the real backend — every request the app
// makes (REST, WebSocket) is intercepted and served from tests/fixtures/
// (real API responses captured once and replayed deterministically), so
// `webServer` only needs to boot the frontend itself. No docker-compose
// stack required to run this suite.
export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  // CI only: a test that fails and then passes on its retry doesn't fail the
  // build, but the github reporter annotates it on the run (a "flaky" notice
  // plus the first attempt's error). A safety net, not a fix: a test that
  // shows up there needs its race found (CLAUDE.md, "Writing tests that don't flake").
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: DEV_URL,
    trace: "retain-on-failure",
    // Set by scripts/cloud-setup.sh in cloud sessions whose network can't
    // reach Playwright's browser CDN: use the image's pre-installed
    // Chromium instead. Unset everywhere else (CI, laptops).
    ...(process.env.PW_CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.PW_CHROMIUM_PATH } } : {}),
  },
  // Two servers: the dev server every spec uses, and a real production
  // preview for production-build.spec.ts. That second one isn't
  // belt-and-braces — Vite's dev server and Rollup handle maplibre-gl's
  // worker differently, and a bug that only existed in the production
  // build reached production precisely because nothing here ever built
  // one. The build is a couple of seconds; reuseExistingServer keeps it
  // off the path when a preview is already up.
  webServer: [
    {
      // VITE_NOTIFY is a build-time flag, off by default in production. The
      // e2e dev server turns it on so the notification specs exercise the
      // shipped code path; the production preview below stays flag-off.
      command: `VITE_NOTIFY=true npm run dev -- --port ${DEV_PORT} --strictPort`,
      url: DEV_URL,
      reuseExistingServer: !process.env.CI,
    },
    {
      command: `npm run build && npx vite preview --port ${PREVIEW_PORT} --strictPort`,
      url: PREVIEW_URL,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
