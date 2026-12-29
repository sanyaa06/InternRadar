import { defineConfig } from '@playwright/test';

const outputDir = process.env.QA_BROWSER_RESULTS ?? 'test-results';

export default defineConfig({
  outputDir,
  testDir: './qa',
  timeout: 65_000,
  expect: { timeout: 12_000 },
  workers: 2,
  reporter: [['list'], ['html', { open: 'never', outputFolder: process.env.QA_BROWSER_REPORT ?? 'playwright-report' }], ['json', { outputFile: `${outputDir}/qa-results.json` }]],
  use: { actionTimeout: 12_000, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  snapshotPathTemplate: '{testDir}/baselines/{platform}/{arg}{ext}',
  updateSnapshots: 'none',
});
