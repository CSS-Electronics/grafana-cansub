import type { PluginOptions } from '@grafana/plugin-e2e';
import { defineConfig } from '@playwright/test';
import baseConfig from './.config/playwright.config';

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig<PluginOptions>(baseConfig, {
  // Tests add data sources; parallel workers race on Grafana's SQLite database.
  workers: 1,
  use: {
    // The CANsub (and its simulator) serve a certificate browsers do not trust by default.
    ignoreHTTPSErrors: true,
  },
});
