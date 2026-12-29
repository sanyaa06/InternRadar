// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuickCapture } from '../../entrypoints/popup/QuickCapture';
import App from '../../entrypoints/sidepanel/App';
import { Today } from '../../entrypoints/sidepanel/WorkspaceViews';
import { OutreachProvider } from '../../entrypoints/sidepanel/OutreachComposer';
import { ASSISTANT_HANDOFF, popupSource, readRoute, routeQuery } from './navigation';
import type { Opportunity } from '../types/opportunity';
import { APPLICATION_STORAGE_KEY, blankApplication } from '../storage/applications';

const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
const capture = (company: string, i: number) => ({
  id: `capture-${i}`, text: company, rawText: company, companyName: company, category: 'Other',
  source: 'Wellfound', capturedAt: '2026-12-24T00:00:00Z', contentHash: `${i}`,
} as Opportunity);
const captures = ['Cedar', 'Maple', 'Pine', 'Spruce'].map(capture);
const events = event();
const activeTab = { id: 8, windowId: 2, url: 'https://wellfound.com/jobs/987-developer', active: true };
const postPickerTab = { ...activeTab, url: 'https://www.linkedin.com/feed/' };
const eventsForTabs = { onActivated: event(), onUpdated: event(), onRemoved: event() };

const originalDialog = ['showModal', 'close'].map(key => Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, key));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  ['showModal', 'close'].forEach(key => Object.defineProperty(HTMLDialogElement.prototype, key, { configurable: true, value: vi.fn() }));
  events.addListener.mockClear();
});
afterEach(() => {
  ['showModal', 'close'].forEach((key, index) => {
    const value = originalDialog[index];
    if (value) Object.defineProperty(HTMLDialogElement.prototype, key, value);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, key);
  });
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('selects popup actions without extracting from the active page', () => {
  expect(popupSource(postPickerTab.url)).toMatchObject({ label: 'LinkedIn', action: 'Pick a post', pick: true });
  expect(popupSource(activeTab.url).action).toBe('Research opportunity');
  expect(popupSource('https://www.ycombinator.com/companies/acme').action).toBe('Save startup');
  expect(popupSource('https://www.workatastartup.com/jobs/88').action).toBe('Save opportunity');
  expect(popupSource('https://acme.example/careers').action).toBe('Capture opportunity');
  expect(popupSource('https://acme.example/about').action).toBe('Bookmark page');
});

it('shows three recent captures, updates the list, and hands off directly to the panel and workspace', async () => {
  let stored = captures;
  const openPanel = vi.fn(async () => undefined);
  const sessionSet = vi.fn(async () => undefined);
  const createTab = vi.fn(async () => undefined);
  const close = vi.spyOn(window, 'close').mockImplementation(() => undefined);
  vi.stubGlobal('browser', {
    tabs: { query: async () => [activeTab], create: createTab },
    runtime: { getURL: (url: string) => `chrome-extension://fake${url}` },
    sidePanel: { open: openPanel },
    storage: { local: { get: async () => ({ internradar_opportunities: stored }) }, session: { set: sessionSet }, onChanged: events },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<QuickCapture />); });
    expect(container.querySelectorAll('.compact-row')).toHaveLength(3);
    expect(container.textContent).not.toContain('Spruce');
    await act(async () => { container.querySelector<HTMLButtonElement>('.quick-source button')!.click(); });
    expect(openPanel).toHaveBeenCalledWith({ windowId: 2 });
    expect(sessionSet).toHaveBeenCalledWith({ [ASSISTANT_HANDOFF]: expect.objectContaining({ tabId: 8, url: activeTab.url, route: { page: 'Radar' } }) });
    await act(async () => { container.querySelector<HTMLButtonElement>('.compact-row')!.click(); });
    expect(createTab).toHaveBeenCalledWith({ url: 'chrome-extension://fake/workspace.html?page=Saved&opportunity=capture-0' });
    stored = [capture('Newest', 5), ...stored];
    await act(async () => { events.addListener.mock.calls.at(-1)![0]({ internradar_opportunities: {} }, 'local'); });
    expect(container.querySelectorAll('.compact-row')).toHaveLength(3);
    expect(container.textContent).toContain('Newest');
  } finally {
    await act(async () => { root.unmount(); });
    close.mockRestore();
  }
});

it('opens a company deep link and only mounts its selected feature tab', async () => {
  const route = { page: 'Discover' as const, company: 'cedar', companyTab: 'Research' as const };
  expect(readRoute(routeQuery(route), 'Today')).toMatchObject(route);
  window.history.replaceState(null, '', `?${routeQuery(route)}`);
  const fetcher = vi.fn(async (input: string, options?: RequestInit) => {
    expect(options?.method ?? 'GET').toBe('GET');
    const path = new URL(input).pathname;
    if (path.endsWith('/search/status')) return Response.json({ providers: [] });
    if (path.endsWith('/profile')) return Response.json({ profile: { projects: [{ name: 'Tooling' }], research_excerpt: 'Project summary' } });
    if (path.endsWith('/companies/cedar')) return Response.json({
      id: 'cedar', name: 'Cedar Labs', description: 'Developer tools', website: 'https://cedarlabs.example.com/',
      notes: '', signals: [], sources: [], reasons: [], missing: [], evidence: [], components: {}, watchlist: false,
    });
    if (path.endsWith('/research')) return Response.json({ current: null, cached: null });
    if (path.endsWith('/contacts')) return Response.json({ contacts: [], channels: [], latest_run: null, latest_analysis: null });
    if (path.endsWith('/companies')) return Response.json({ items: [], total: 0 });
    if (path.endsWith('/preferences')) return Response.json(null);
    return Response.json([]);
  });
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('browser', {
    tabs: { query: async () => [activeTab], ...eventsForTabs },
    runtime: { onMessage: event() },
    storage: { local: { get: async () => ({}) }, onChanged: events },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<OutreachProvider><App workspace /></OutreachProvider>); });
    expect(container.querySelector('.workspace-nav [aria-current]')?.textContent).toBe('Discover');
    expect(container.querySelector('dialog h2')?.textContent).toBe('Cedar Labs');
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Research');
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/companies/cedar/research'))).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/companies/cedar/contacts'))).toBe(false);
    const contacts = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent === 'Contacts');
    await act(async () => { contacts!.click(); });
    expect(window.location.search).toContain('companyTab=Contacts');
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/companies/cedar/contacts'))).toBe(true);
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toContain('Find people and emails');
    expect(container.querySelector('[role="tabpanel"]')?.textContent).not.toContain('Start research');
  } finally {
    await act(async () => { root.unmount(); });
  }
});

it('restores a saved Gmail draft directly in the workspace without generating or opening Gmail', async () => {
  window.history.replaceState(null, '', '?page=Saved&composer=1&draft=draft-1');
  const existing = { id: 'draft-1', company: 'Cedar Labs', to: 'careers@example.com', cc: '', subject: 'Student internship',
    body: 'Saved message', purpose: 'Speculative outreach', mode: 'manual', updatedAt: '2026-12-24', createdAt: '2026-12-24' };
  const createTab = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok' })));
  vi.stubGlobal('browser', {
    tabs: { create: createTab, ...eventsForTabs }, runtime: { onMessage: event() },
    storage: { local: { get: async (key: string) => key === 'internradar_outreach_drafts' ? { [key]: [existing] } : {} }, onChanged: events },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<OutreachProvider><App workspace /></OutreachProvider>); });
    expect(container.querySelector<HTMLTextAreaElement>('dialog textarea')?.value).toBe('Saved message');
    expect(container.querySelector('.fixed-actions')?.textContent).toContain('Open in Gmail');
    expect(createTab).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
  }
});

it('recovers an existing investigation in the workspace and reads no external providers', async () => {
  window.history.replaceState(null, '', `?${routeQuery({ page: 'Radar', listing: activeTab.url })}`);
  const stages = Object.fromEntries(['identity', 'vacancy', 'research', 'fit', 'contacts', 'outreach']
    .map(stage => [stage, { status: 'partial', detail: '' }]));
  const fetcher = vi.fn(async (input: string, options?: RequestInit) => {
    expect(options?.method ?? 'GET').toBe('GET');
    return Response.json(input.includes('/investigations?') ? {
      id: 'saved-run', status: 'partial', credits: 2, max_credits: 6, stages,
      company: { name: 'Cedar Labs' }, request: { company: 'Cedar Labs', role: 'Backend Intern', url: activeTab.url },
      vacancy: { status: 'No independently located vacancy' }, fit: { score: null, projects: [], matches: [] },
    } : { status: 'ok' });
  });
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('browser', {
    runtime: { onMessage: event() }, tabs: eventsForTabs,
    storage: { local: { get: async () => ({}) }, onChanged: events },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<App workspace />); });
    expect(container.textContent).toContain('Cedar Labs');
    expect(container.textContent).toContain('2 of 6 Tavily credits used');
    expect(container.textContent).toContain('Technical fit unknown');
    expect(container.textContent).toContain('Retry unfinished stages');
    expect(fetcher.mock.calls.every(([url]) => new URL(url).hostname === '127.0.0.1')).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
  }
});

it('opens an existing application with advanced details collapsed without updating its status', async () => {
  window.history.replaceState(null, '', '?page=Tracker&application=existing-app');
  const when = '2026-12-24T00:00:00Z';
  const application = { ...blankApplication(), id: 'existing-app', revision: 0, company: 'Cedar Labs', role: 'Backend Intern',
    status: 'Applied', createdAt: when, updatedAt: when, activity: [] };
  const write = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok' })));
  vi.stubGlobal('browser', {
    tabs: eventsForTabs, runtime: { onMessage: event() }, storage: {
      local: { get: async (key: string) => key === APPLICATION_STORAGE_KEY ? { [key]: [application] } : {}, set: write },
      onChanged: events,
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<App workspace />); });
    expect(container.querySelector('dialog h2')?.textContent).toBe('Cedar Labs');
    expect(container.querySelector('select[aria-label="Status for Cedar Labs"] option:checked')?.textContent).toBe('Applied');
    const advanced = [...container.querySelectorAll<HTMLDetailsElement>('dialog details')]
      .find(item => item.querySelector('summary')?.textContent === 'Advanced details');
    expect(advanced?.open).toBe(false);
    expect(write).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
  }
});

it('groups Saved captures by company category and keeps uncertain captures in Unknown', async () => {
  window.history.replaceState(null, '', '?page=Saved');
  const stored = [{ ...capture('Startup capture', 12), startupId: 'startup' }, capture('Unclassified capture', 13)];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('/company-categories') ? { startup: 'Startup' } : { status: 'ok' })));
  vi.stubGlobal('browser', {
    tabs: eventsForTabs, runtime: { onMessage: event() },
    storage: { local: { get: async (key: string) => key === 'internradar_opportunities' ? { [key]: stored } : {} }, onChanged: events },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<App workspace />); });
    expect(container.querySelector('[aria-label="Startup"]')?.textContent).toContain('Startup capture');
    expect(container.querySelector('[aria-label="Unknown"]')?.textContent).toContain('Unclassified capture');
    const filter = container.querySelector<HTMLSelectElement>('select[aria-label="Company category"]')!;
    await act(async () => {
      filter.value = 'Startup';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Unknown"]')).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
  }
});

it('shows independent saved-opportunity navigation and contact tools without spending credits on open', async () => {
  window.history.replaceState(null, '', '?page=Saved&opportunity=capture-0');
  const saved = { ...capture('Cedar', 0), startupId: 'cedar', originalUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:123/',
    source: 'LinkedIn', authorName: 'Cedar Founder', rawText: 'Cedar is hiring a software engineer.' };
  const fetcher = vi.fn(async (_input: string, _options?: RequestInit) => Response.json({ items: [], contacts: [], channels: [] }));
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('browser', {
    tabs: { query: async () => [activeTab], ...eventsForTabs },
    runtime: { onMessage: events },
    storage: { local: { get: async () => ({ internradar_opportunities: [saved] }) }, onChanged: events },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<OutreachProvider><App workspace /></OutreachProvider>); });
    const nav = container.querySelector('nav[aria-label="Saved opportunity navigation"]');
    expect([...nav!.querySelectorAll('button')].map(button => button.textContent)).toEqual(['← All saved opportunities', 'Open company']);
    for (const label of ['Find people and emails', 'Research company', 'How can I contribute?', 'Compose email', 'Track application', 'Retry author detection', 'Find author']) {
      expect(container.textContent).toContain(label);
    }
    await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Find people and emails')!.click(); });
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/companies/cedar/contacts'))).toBe(true);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('/contacts')).every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
  } finally { await act(async () => { root.unmount(); }); }
});


it('shows data-derived workspace empty states', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [] })));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<Today opportunities={[]} records={[]} pendingCapture={false} onNavigate={() => undefined} />); });
    expect(container.textContent).toContain('No saved captures.');
    expect(container.textContent).toContain('No follow-ups or deadlines need attention.');
    expect(container.textContent).toContain('No companies on your watchlist.');
  } finally { await act(async () => { root.unmount(); }); }
});
