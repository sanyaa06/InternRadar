import { visual, accessibility } from './visual';
import { test, expect } from './harness';

const targets = [
  ['popup', '', 320], ['popup', '', 340], ['popup', '', 360], ['popup', '', 400],
  ['sidepanel', '?page=Radar', 320], ['sidepanel', '?page=Radar', 400], ['sidepanel', '?page=Radar', 600],
  ['workspace', '?page=Today', 860], ['workspace', '?page=Today', 1024], ['workspace', '?page=Today', 1440],
  ['workspace', '?page=Discover', 1024], ['workspace', '?page=Tracker', 1024],
  ['workspace', '?page=My+profile', 1024], ['workspace', '?page=Settings', 1024],
  ['workspace', '?page=Saved', 1024], ['workspace', '?page=Contacts', 1024],
] as const;

for (const [entry, query, width] of targets) {
  const name = `${entry}-${new URLSearchParams(query).get('page') ?? 'capture'}-${width}`.replaceAll(' ', '-');
  test(`layout · ${name}`, async ({ qa }, info) => {
    const page = await qa.open(entry, query);
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('#root')).not.toBeEmpty();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const metrics = await page.evaluate(() => ({
      width: innerWidth,
      scroll: document.documentElement.scrollWidth,
      clipped: Array.from(document.querySelectorAll('button')).filter(button => {
        const box = button.getBoundingClientRect();
        return box.width > 0 && (box.left < -1 || box.right > innerWidth + 1);
      }).map(button => button.textContent?.trim()),
    }));
    await visual(page, info, name);
    if (entry === 'popup') {
      for (const label of ['Open workspace', 'Open assistant', 'Expand assistant', 'Open full workspace']) {
        await expect(page.getByRole('button', { name: label, exact: true })).toBeVisible();
      }
      const defects = await page.locator('.quick-capture button').evaluateAll(buttons => {
        const bounds = buttons.map(button => button.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0);
        return {
          clippedLabels: buttons.filter(button => button.scrollWidth > button.clientWidth + 1).map(button => button.textContent),
          overlaps: bounds.some((a, index) => bounds.slice(index + 1).some(b =>
            Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1)),
        };
      });
      expect(defects).toEqual({ clippedLabels: [], overlaps: false });
    }
    expect(metrics.scroll).toBeLessThanOrEqual(metrics.width + 1);
    expect(metrics.clipped).toEqual([]);
    if ((entry === 'popup' && width === 360) || (width === 1024 &&
      ['?page=Today', '?page=Tracker', '?page=My+profile', '?page=Settings'].includes(query))) {
      await accessibility(page, info);
    }
  });
}

test('popup controls can be reached by keyboard with visible focus', async ({ qa }) => {
  const page = await qa.open('popup');
  await expect(page.getByRole('button', { name: 'Open workspace', exact: true })).toBeVisible();
  await expect(page.locator('.quick-source button')).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Open workspace', exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.matches(':focus-visible'))).toBe(true);
  await page.keyboard.press('Tab');
  await expect(page.locator('.quick-source button')).toBeFocused();
});
