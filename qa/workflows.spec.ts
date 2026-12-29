import { test, expect } from './harness';
import { visual, accessibility } from './visual';
import type { Page } from '@playwright/test';

async function api<T>(page: Page, path: string, method = 'GET', body?: unknown): Promise<T> {
  return page.evaluate(async ({ path, method, body }) => {
    const response = await fetch(`http://127.0.0.1:8000/api/v1${path}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error(`Fixture API failed: ${method} ${path} ${response.status}`);
    return response.json();
  }, { path, method, body }) as Promise<T>;
}

type Radar = {
  excerpt_hash: string;
  agent?: { status: string; diagnostics: { execution: string; rejected_evaluations: number; shortlist_preserved?: boolean } };
  shortlist?: { recommendations: { id: string }[] };
};

for (const scenario of [
  { name: 'eco', approved: [], outcome: 'Eco' },
  { name: 'success', approved: ['gemini'], outcome: 'AI-assisted planning' },
  { name: 'success', approved: ['groq'], outcome: 'AI-assisted evaluation' },
  { name: 'success', approved: ['gemini', 'groq'], outcome: 'Full dual-provider AI discovery' },
  { name: 'gemini503', approved: ['gemini', 'groq'], outcome: 'AI-assisted evaluation' },
  { name: 'groq_invalid', approved: ['gemini', 'groq'], outcome: 'AI-assisted planning' },
  { name: 'groq_partial', approved: ['gemini', 'groq'], outcome: 'Full dual-provider AI discovery' },
  { name: 'both_fail', approved: ['gemini', 'groq'], outcome: 'Eco' },
]) {
  test(`Radar · ${scenario.name} · ${scenario.approved.join('+') || 'local'}`, async ({ qa }, info) => {
    await qa.scenario(scenario.name);
    const page = await qa.open('workspace', '?page=Today');
    const before = await api<Radar>(page, '/discovery/daily-radar');
    for (const provider of scenario.approved) {
      await api(page, '/discovery/daily-radar/consent', 'PUT', { provider, excerpt_hash: before.excerpt_hash });
    }
    await page.reload();
    if (scenario.approved.length) await page.getByLabel('Run mode').selectOption('smart');
    const label = scenario.approved.length === 1
      ? `Continue with ${scenario.approved[0] === 'gemini' ? 'Gemini' : 'Groq'} only`
      : 'Discover new startups';
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect.poll(async () => {
      const agent = (await api<Radar>(page, '/discovery/daily-radar')).agent;
      return agent && ['completed', 'partial'].includes(agent.status) ? agent.diagnostics.execution : undefined;
    }).toBe(scenario.outcome);
    const after = await api<Radar>(page, '/discovery/daily-radar');
    expect(after.shortlist?.recommendations.length).toBeGreaterThan(0);
    if (scenario.name === 'groq_partial') expect(after.agent?.diagnostics.rejected_evaluations).toBeGreaterThan(0);
    const activity = (await qa.inspect()).calls.filter(call => call.kind !== 'tavily');
    expect(activity.map(call => call.kind).sort()).toEqual([...scenario.approved].sort());
    expect(activity.every(call => !call.private_field)).toBe(true);
    await expect(page.getByRole('heading', { name: 'Emerging Products' })).toBeVisible();
    if (scenario.name === 'groq_partial') {
      await expect(page.getByText(/Executed in Full dual-provider AI discovery/)).toBeVisible();
      await expect(page.locator('.radar-company-recommendations article').first()).toBeVisible();
      await visual(page, info, 'radar-partial-evaluations');
    }
  });
}

test('Radar shows budget exhaustion and preserves the shortlist on an empty refresh', async ({ qa }) => {
  await qa.scenario('success', 0);
  const page = await qa.open('workspace', '?page=Today');
  const radar = await api<Radar>(page, '/discovery/daily-radar');
  await api(page, '/discovery/daily-radar/consent', 'PUT', { provider: 'gemini', excerpt_hash: radar.excerpt_hash });
  await page.reload();
  await page.getByLabel('Run mode').selectOption('smart');
  await expect(page.getByRole('region', { name: 'AI discovery readiness' })).toContainText('attempts budget');
  await page.getByRole('button', { name: 'Continue in Eco' }).click();
  await expect.poll(async () => (await api<Radar>(page, '/discovery/daily-radar')).agent?.diagnostics.execution).toBe('Eco');
  expect((await qa.inspect()).calls.filter(call => call.kind !== 'tavily')).toHaveLength(0);
  await page.getByRole('button', { name: 'Explore more from my library' }).click();
  await expect.poll(async () => (await api<Radar>(page, '/discovery/daily-radar')).agent?.diagnostics.execution).toBe('Local refresh');
});

test('contact discovery and company research are opt-in and cached', async ({ qa }, info) => {
  const cedar = (await qa.inspect()).companies.find(row => row.name === 'Cedar Relay')!;
  const contacts = await qa.open('workspace', `?page=Discover&company=${cedar.id}&companyTab=Contacts`);
  await expect(contacts.getByText('Contact intelligence', { exact: true })).toBeVisible();
  expect((await qa.inspect()).calls).toEqual([]);
  await contacts.getByRole('button', { name: 'Add contact', exact: true }).click();
  await contacts.getByLabel('Name', { exact: true }).fill('Alex Example');
  await contacts.getByLabel('Professional role').fill('Recruiter');
  await contacts.getByLabel('LinkedIn profile URL').fill('https://www.linkedin.com/in/alex-example/');
  await contacts.getByRole('button', { name: 'Save contact', exact: true }).click();
  await expect(contacts.getByRole('heading', { name: 'Alex Example' })).toBeVisible();
  await contacts.reload();
  await expect(contacts.getByRole('heading', { name: 'Alex Example' })).toBeVisible();
  await contacts.getByRole('link', { name: 'Open professional profile' }).scrollIntoViewIfNeeded();
  await visual(contacts, info, 'contact-profile-without-email');
  await accessibility(contacts, info);
  const research = await qa.open('workspace', `?page=Discover&company=${cedar.id}&companyTab=Research`);
  await expect(research.getByRole('heading', { name: 'AI company research' })).toBeVisible();
  expect((await qa.inspect()).calls).toEqual([]);
  await research.getByRole('button', { name: 'AI Research', exact: true }).click();
  await expect(research.getByText('Cedar Relay builds API testing software for developer teams.', { exact: false }).first()).toBeVisible();
  const original = (await qa.inspect()).calls;
  expect(original.filter(call => call.kind === 'groq')).toHaveLength(1);
  expect(original.some(call => call.private_field || call.profile_shared)).toBe(false);
  const cache = await api<{ cache: string }>(research, `/discovery/companies/${cedar.id}/research`, 'POST', { mode: 'quick', provider: 'auto' });
  expect(cache.cache).toBe('hit');
  await research.reload();
  await research.getByText('Research run diagnostics', { exact: true }).scrollIntoViewIfNeeded();
  await visual(research, info, 'company-research');
  await accessibility(research, info);
  expect((await qa.inspect()).calls).toEqual(original);
});

test('resume replacement failure and browser restart preserve the local PDF', async ({ qa }, info) => {
  const profile = await qa.open('workspace', '?page=My+profile');
  const input = profile.getByLabel('Choose a resume PDF');
  const synthetic = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  await input.setInputFiles({ name: 'synthetic-resume.pdf', mimeType: 'application/pdf', buffer: synthetic });
  await expect(profile.getByText('Resume saved locally.', { exact: true })).toBeVisible();
  await input.setInputFiles({ name: 'invalid.pdf', mimeType: 'application/pdf', buffer: Buffer.from('invalid') });
  await expect(profile.getByRole('alert')).toContainText(/PDF/i);
  await profile.getByRole('alert').scrollIntoViewIfNeeded();
  await visual(profile, info, 'resume-invalid-replacement');
  await expect(profile.getByText('synthetic-resume.pdf')).toBeVisible();
  await qa.restartBrowser();
  const reopened = await qa.open('workspace', '?page=My+profile');
  await expect(reopened.getByText('synthetic-resume.pdf')).toBeVisible();
  reopened.on('dialog', dialog => dialog.accept());
  await reopened.getByRole('button', { name: 'Delete PDF' }).click();
  await expect(reopened.getByText('Resume deleted from this Chrome profile.')).toBeVisible();
  expect((await qa.inspect()).calls).toEqual([]);
});

test('Tracker persists a manual follow-up and notes across workspace entrypoints', async ({ qa }) => {
  const tracker = await qa.open('workspace', '?page=Tracker');
  await tracker.getByRole('button', { name: 'Add application' }).click();
  const editor = tracker.getByRole('dialog');
  await editor.getByLabel('Company', { exact: true }).fill('Cedar Relay');
  await editor.getByLabel('Role or area of interest', { exact: true }).fill('Backend engineer');
  await editor.getByLabel('Personal notes').fill('Synthetic QA note');
  await editor.getByText('Advanced details', { exact: true }).click();
  await editor.getByLabel('Follow-up', { exact: true }).fill('2025-01-01');
  await editor.getByRole('button', { name: 'Create application' }).click();
  await expect(tracker.getByRole('table', { name: 'Applications' })).toContainText('Cedar Relay');
  const today = await qa.open('workspace', '?page=Today');
  await expect(today.getByText('Follow-up overdue', { exact: false })).toBeVisible();
});

test('Radar recovers a durable run after backend restart without repeating the planner', async ({ qa }) => {
  await qa.scenario('restart');
  const page = await qa.open('workspace', '?page=Today');
  const radar = await api<Radar>(page, '/discovery/daily-radar');
  await api(page, '/discovery/daily-radar/consent', 'PUT', { provider: 'gemini', excerpt_hash: radar.excerpt_hash });
  await page.reload();
  await page.getByLabel('Run mode').selectOption('smart');
  await page.getByRole('button', { name: 'Continue with Gemini only' }).click();
  await expect.poll(async () => (await qa.inspect()).calls.some(row => row.kind === 'checkpoint')).toBe(true);
  await page.close();
  await qa.restartBackend();
  const reopened = await qa.open('workspace', '?page=Today');
  await api(reopened, '/discovery/daily-radar/resume', 'POST');
  await expect.poll(async () => (await api<Radar>(reopened, '/discovery/daily-radar')).agent?.diagnostics.execution).toBe('AI-assisted planning');
  expect((await qa.inspect()).calls.filter(call => call.kind === 'gemini')).toHaveLength(1);
});

test('onboarding Save and exit resumes at the saved step', async ({ qa }) => {
  const profile = await qa.open('workspace', '?page=My+profile&setup=1');
  const start = profile.getByRole('button', { name: 'Get started' });
  if (await start.isVisible()) await start.click();
  await expect(profile.getByLabel('Full name')).toBeVisible();
  await profile.getByLabel('Full name').fill('Synthetic QA Person');
  await profile.getByRole('button', { name: 'Save and exit' }).click();
  await expect(profile).toHaveURL(/page=Today/);
  const resumed = await qa.open('workspace', '?page=My+profile&setup=1');
  await expect(resumed.getByLabel('Full name')).toHaveValue('Synthetic QA Person');
});

test('Gmail handoff uses a fixture tab and leaves Tracker submission unset', async ({ qa }) => {
  await qa.context.route('https://mail.google.com/**', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><html lang="en"><title>Mock Gmail</title><h1>Mock Gmail compose</h1></html>',
  }));
  const workspace = await qa.open('workspace', '?page=Today&composer=1');
  await expect(workspace.getByLabel('Subject')).toBeVisible();
  await workspace.getByLabel('To', { exact: true }).fill('recruiting@example.invalid');
  await workspace.getByLabel('Subject').fill('Synthetic introduction');
  await workspace.getByLabel('Message').fill('QA draft. Do not send.');
  const [gmail] = await Promise.all([
    qa.context.waitForEvent('page'),
    workspace.getByRole('button', { name: 'Open in Gmail' }).click(),
  ]);
  await expect(gmail.getByRole('heading', { name: 'Mock Gmail compose' })).toBeVisible();
  expect(new URL(gmail.url()).searchParams.get('to')).toBe('recruiting@example.invalid');
  const storage = await qa.state();
  expect(Object.entries(storage).filter(([key]) => key.includes('applications')).flatMap(([, value]) => value as unknown[])).toEqual([]);
  expect((await qa.inspect()).calls).toEqual([]);
});

test('Radar cooldown blocks Gemini and leaves Groq usable', async ({ qa }) => {
  await qa.scenario('cooldown');
  const page = await qa.open('workspace', '?page=Today');
  const radar = await api<Radar>(page, '/discovery/daily-radar');
  for (const provider of ['gemini', 'groq']) {
    await api(page, '/discovery/daily-radar/consent', 'PUT', { provider, excerpt_hash: radar.excerpt_hash });
  }
  await page.reload();
  await page.getByLabel('Run mode').selectOption('smart');
  await expect(page.getByText(/Gemini shared daily provider cooldown/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue with Groq only' }).click();
  await expect.poll(async () => (await qa.inspect()).calls.filter(call => call.kind === 'groq').length).toBe(1);
  expect((await qa.inspect()).calls.filter(call => call.kind === 'gemini')).toHaveLength(0);
});

test('a second fresh discovery preserves the existing shortlist when the only result is already known', async ({ qa }) => {
  const page = await qa.open('workspace', '?page=Today');
  const discover = page.getByRole('button', { name: 'Discover new startups', exact: true });
  await discover.click();
  await expect.poll(async () => (await api<Radar>(page, '/discovery/daily-radar')).shortlist?.recommendations?.length ?? 0).toBeGreaterThan(0);
  const before = (await api<Radar>(page, '/discovery/daily-radar')).shortlist?.recommendations.map(item => item.id);
  await discover.click();
  await expect.poll(async () => (await api<Radar>(page, '/discovery/daily-radar')).agent?.diagnostics.shortlist_preserved).toBe(true);
  expect((await api<Radar>(page, '/discovery/daily-radar')).shortlist?.recommendations.map(item => item.id)).toEqual(before);
});

test('research shares only reviewed career fields with a named provider', async ({ qa }) => {
  const cedar = (await qa.inspect()).companies.find(row => row.name === 'Cedar Relay')!;
  const page = await qa.open('workspace', `?page=Discover&company=${cedar.id}&companyTab=Research`);
  await page.getByLabel(/^Provider/).last().selectOption('groq');
  await page.getByText('Review optional career excerpt', { exact: true }).click();
  await page.getByLabel('roles', { exact: true }).check();
  await expect(page.locator('blockquote').filter({ hasText: 'Roles: Backend engineer' })).toBeVisible();
  await page.getByLabel('Share this exact excerpt with groq', { exact: true }).check();
  await page.getByRole('button', { name: 'AI Research', exact: true }).click();
  await expect.poll(async () => (await qa.inspect()).calls.filter(call => call.stage === 'Research')).toEqual([
    { kind: 'groq', stage: 'Research', private_field: false, profile_shared: true },
  ]);
});
