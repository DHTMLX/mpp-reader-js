import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

// Two projects: `node` runs every test with `@xmldom/xmldom` as the
// `globalThis.DOMParser` shim (`pnpm test`); `chromium` runs the XML tests
// in headless Chromium against the platform `DOMParser` (`pnpm test:browser`,
// after `pnpm exec playwright install chromium` once per machine).
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: ["test/**/*.test.ts"],
          environment: "node",
          setupFiles: ["test/setup/node.ts"],
        },
      },
      {
        // The worker test imports the shim in the browser; optimizing it
        // up front keeps Vite from reloading the run when it first sees it.
        optimizeDeps: { include: ["@xmldom/xmldom"] },
        test: {
          name: "chromium",
          include: [
            "test/dom-parser.test.ts",
            "test/mspdi-*.test.ts",
            "test/entry-points.test.ts",
            "test/worker.test.ts",
          ],
          setupFiles: ["test/setup/browser.ts"],
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            screenshotFailures: false,
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
});
