import { test, expect } from './harness';
import { visual, accessibility } from './visual';
import { linkedInCases, linkedinPage } from './fixtures/linkedin';

for (const [index, fixture] of linkedInCases.entries()) {
  test(`LinkedIn capture to Saved · ${fixture.name}`, async ({ qa }, info) => {
    await qa.context.route('https://www.linkedin.com/**', route => route.fulfill({
      contentType: 'text/html', body: linkedinPage(fixture, index),
    }));
    const source = await qa.context.newPage();
    await source.goto('https://www.linkedin.com/feed/');
    await source.getByRole('button', { name: 'Save this LinkedIn post to InternRadar' }).click();
    await expect.poll(async () => ((await qa.state()).internradar_opportunities as unknown[] | undefined)?.length).toBe(1);
    const [saved] = (await qa.state()).internradar_opportunities as [{
      id: string; authorName: string; authorProfileUrl?: string; signalCategory: string;
      structured: { hiringCompanyName?: { value: string }; roleTitles: { title: string }[]; location?: { value: string };
        requiredSkills: { value: string }[]; recruitmentEvent?: { date?: string } };
    }];
    expect(saved.authorName).toBe(fixture.author);
    expect(saved.signalCategory).toBe(fixture.signal);
    expect(saved.authorProfileUrl).toBe(fixture.slug ? `https://www.linkedin.com/in/${fixture.slug}/` : undefined);
    expect(saved.structured.location?.value).toBeUndefined();
    if (fixture.role) {
      expect(saved.structured.hiringCompanyName?.value).toBe(fixture.company);
      expect(saved.structured.roleTitles.map(role => role.title)).toContain(fixture.role);
    }
    for (const skill of fixture.skills ?? []) expect(saved.structured.requiredSkills.map(field => field.value)).toContain(skill);
    if (fixture.event) expect(saved.structured.recruitmentEvent?.date).toContain(fixture.event);
    const page = await qa.open('workspace', `?page=Saved&opportunity=${saved.id}`);
    await expect(page.getByRole('navigation', { name: 'Saved opportunity navigation' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Find people and emails' })).toBeVisible();
    if (fixture.name === 'TensorTonic') await accessibility(page, info);
    if (fixture.slug) {
      const link = page.getByRole('link', { name: fixture.author, exact: true });
      await expect(link).toHaveAttribute('href', saved.authorProfileUrl!);
      const [profile] = await Promise.all([page.waitForEvent('popup'), link.click()]);
      await expect(profile).toHaveURL(saved.authorProfileUrl!);
      await profile.close();
    } else {
      await expect(page.getByText('Profile unverified', { exact: false })).toBeVisible();
      await expect(page.getByText('Correct author profile URL')).toBeVisible();
      if (fixture.name === 'FreechargeBiz') {
        await page.getByText('Correct author profile URL').click();
        await visual(page, info, 'saved-author-correction');
        await page.getByLabel('LinkedIn profile URL').fill('https://www.linkedin.com/in/manual-qa-author/');
        await page.getByRole('button', { name: 'Save profile URL' }).click();
        await expect(page.getByRole('link', { name: 'Open manually supplied profile' })).toHaveAttribute('href', /manual-qa-author/);
      }
    }
    const popup = await qa.open('popup');
    await expect(popup.getByRole('heading', { name: 'Recent captures' })).toBeVisible();
    await expect(popup.locator('.compact-row')).toHaveCount(1);
    expect((await qa.inspect()).calls).toEqual([]);
  });
}

test('LinkedIn recognizes a bare hiring sentence ending in a period', async ({ qa }) => {
  const fixture = { ...linkedInCases[1]!, body: 'IBM is hiring.\nRoles: Associate System Engineer' };
  await qa.context.route('https://www.linkedin.com/**', route => route.fulfill({
    contentType: 'text/html', body: linkedinPage(fixture, 99),
  }));
  const page = await qa.context.newPage();
  await page.goto('https://www.linkedin.com/feed/');
  await page.getByRole('button', { name: 'Save this LinkedIn post to InternRadar' }).click();
  await expect.poll(async () => ((await qa.state()).internradar_opportunities as unknown[] | undefined)?.length).toBe(1);
  await expect.poll(async () => {
    const [item] = (await qa.state()).internradar_opportunities as [{ startupId?: string }];
    return item.startupId;
  }).toMatch(/^[a-z0-9]+$/);
  const [saved] = (await qa.state()).internradar_opportunities as [{
    id: string; startupId: string; structured: { hiringCompanyName?: { value: string } };
  }];
  expect(saved.structured.hiringCompanyName?.value).toBe('IBM');
  expect((await qa.inspect()).companies).toContainEqual({ id: saved.startupId, name: 'IBM' });

  const workspace = await qa.open('workspace', `?page=Saved&opportunity=${saved.id}`);
  await expect(workspace.getByRole('heading', { name: 'IBM', exact: true })).toBeVisible();
  await workspace.getByRole('button', { name: 'Research company', exact: true }).click();
  await expect(workspace.getByRole('heading', { name: 'AI company research' })).toBeVisible();
  await workspace.getByRole('button', { name: 'Find people and emails', exact: true }).click();
  await expect(workspace.getByText('Contact intelligence', { exact: true })).toBeVisible();
  await workspace.getByRole('button', { name: 'Track application', exact: true }).click();
  const tracker = workspace.getByRole('dialog');
  await expect(tracker.getByLabel('Company', { exact: true })).toHaveValue('IBM');
  await tracker.getByRole('button', { name: 'Create application' }).click();
  const applications = await qa.open('workspace', '?page=Tracker');
  await expect(applications.getByRole('table', { name: 'Applications' })).toContainText('IBM');
  const reopened = await qa.open('workspace', `?page=Saved&opportunity=${saved.id}`);
  await reopened.getByRole('button', { name: 'Open company', exact: true }).click();
  await expect(reopened).toHaveURL(new RegExp(`company=${saved.startupId}`));
  await expect(reopened.getByRole('dialog').getByRole('heading', { name: 'IBM', exact: true })).toBeVisible();
  expect((await qa.inspect()).calls).toEqual([]);
});
