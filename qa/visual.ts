import type { Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { access } from 'node:fs/promises';

export async function visual(page: Page, info: TestInfo, name: string) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const options = { animations: 'disabled', caret: 'hide' } as const;
  const approved = await access(info.snapshotPath(`${name}.png`)).then(() => true, () => false);
  if (approved || process.env.QA_REQUIRE_BASELINES === '1') {
    await expect(page).toHaveScreenshot(`${name}.png`, options);
  } else {
    await info.attach(`candidate-${name}`, { body: await page.screenshot(options), contentType: 'image/png' });
  }
}

export async function accessibility(page: Page, info: TestInfo) {
  const results = await new AxeBuilder({ page }).analyze();
  await info.attach('axe', { body: JSON.stringify(results.violations, null, 2), contentType: 'application/json' });
  expect(results.violations.filter(item => item.impact === 'critical' || item.impact === 'serious')
    .map(item => `${item.impact}: ${item.id}`)).toEqual([]);
}
