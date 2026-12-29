// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import App from '../../entrypoints/sidepanel/App';
import { PENDING_SELECTION, pendingSelection } from './selectionCapture';

it('switches Radar controls with tab activation and same-tab URL updates', async () => {
  let active = { id: 1, active: true, url: 'https://wellfound.com/jobs' };
  const updated = { addListener: vi.fn(), removeListener: vi.fn() };
  const activated = { addListener: vi.fn(), removeListener: vi.fn() };
  const event = { addListener: vi.fn(), removeListener: vi.fn() };
  const sendMessage = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok' })));
  vi.stubGlobal('browser', {
    storage: { local: { get: async () => ({}) }, onChanged: event },
    runtime: { onMessage: event, getURL: (path: string) => `chrome-extension://fixture${path}` },
    tabs: { query: async () => [active], sendMessage, onActivated: activated, onUpdated: updated, onRemoved: event },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const urlInput = () => container.querySelector<HTMLInputElement>('input[type=url]')?.value;
  async function navigate(url: string, switchTab = false) {
    active = { ...active, id: active.id + Number(switchTab), url };
    await act(async () => {
      if (switchTab) activated.addListener.mock.calls[0]![0]({ tabId: active.id });
      else updated.addListener.mock.calls[0]![0](active.id, { url }, active);
    });
  }
  try {
    await act(async () => { root.render(<App />); });
    expect(container.textContent).toContain('Open an individual Wellfound job listing');
    expect(container.textContent).not.toContain('Pick a post');
    await navigate('https://wellfound.com/jobs/123-backend-intern');
    expect(container.textContent).toContain('Wellfound Opportunity Assistant');
    expect(container.textContent).toContain('Research opportunity');
    expect(container.textContent).toContain('Just save for later');
    expect(container.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe(active.url);
    await navigate('https://www.ycombinator.com/companies', true);
    expect(container.textContent).toContain('Open an individual YC company profile');
    await navigate('https://www.ycombinator.com/companies/acme');
    expect(container.textContent).toContain('Save startup');
    expect(container.textContent).toContain('YC batch');
    expect(urlInput()).toBe(active.url);
    await navigate('https://www.ycombinator.com/companies/acme/jobs/abc-intern');
    expect(container.textContent).toContain('Save opportunity');
    await navigate('https://example.com/careers', true);
    expect(container.textContent).toContain('Bookmark page');
    expect(urlInput()).toBe(active.url);
    expect(sendMessage).not.toHaveBeenCalled();
    await navigate('https://www.linkedin.com/feed/', true);
    expect(container.textContent).toContain('Capture post');
    expect(container.textContent).toContain('Pick a post');
    expect(container.textContent).toContain('Automatic AI enrichment');
    expect(sendMessage).toHaveBeenCalledWith(active.id, { type: 'PING_LINKEDIN_CONTENT' });
    await navigate('chrome-extension://fixture/workspace.html?page=Today', true);
    expect(container.textContent).toContain('InternRadar workspace');
    expect(container.textContent).not.toContain('Bookmark page');
    expect(container.textContent).not.toContain('Capture post');
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});

it('restores a pending selection, saves through local company import, and shows follow-up actions', async () => {
  const url = 'http://localhost:1234/jobs/backend';
  const pending = pendingSelection({ pageUrl: url, selectionText: 'Company: Cedar Labs\nRole: Backend Engineer\nLocation: Pune' }, 1);
  const session: Record<string, unknown> = { [PENDING_SELECTION]: pending };
  const local: Record<string, unknown> = {};
  const event = { addListener: vi.fn(), removeListener: vi.fn() };
  const storageEvent = { addListener: vi.fn(), removeListener: vi.fn() };
  const fetcher = vi.fn(async (input: string) => Response.json(input.endsWith('/companies/import')
    ? { id: 'cedar', name: 'Cedar Labs', created: true } : { status: 'ok' }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetcher);
  const dialogMethods = ['showModal', 'close'] as const;
  const descriptors = dialogMethods.map(key => Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, key));
  for (const key of dialogMethods) Object.defineProperty(HTMLDialogElement.prototype, key, { configurable: true, value: vi.fn() });
  vi.stubGlobal('browser', {
    storage: {
      local: { get: async (key: string) => ({ [key]: local[key] }), set: async (value: object) => Object.assign(local, value) },
      session: { get: async () => session, remove: async (key: string) => {
        delete session[key];
        storageEvent.addListener.mock.calls.forEach(([listener]) => listener({ [key]: {} }, 'session'));
      } },
      onChanged: storageEvent,
    },
    runtime: { onMessage: event },
    tabs: { query: async () => [{ id: 1, url }], onActivated: event, onUpdated: event, onRemoved: event },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<App />); });
    const dialog = container.querySelector('dialog')!;
    expect(dialog.textContent).toContain('Review selection');
    expect([...dialog.querySelectorAll('input')].map(input => input.value)).toEqual(expect.arrayContaining([url, 'Cedar Labs', 'Backend Engineer']));
    expect(fetcher.mock.calls.every(([input]) => input.endsWith('/health'))).toBe(true);
    await act(async () => { dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(container.querySelector('dialog')).toBeNull();
    expect(fetcher.mock.calls.filter(([input]) => !input.endsWith('/health')).map(([input]) => new URL(input).pathname))
      .toEqual(['/api/v1/discovery/companies/import']);
    for (const action of ['Open company', 'Research company', 'Find people and emails', 'Track application', 'Prepare supplementary outreach']) {
      expect(container.textContent).toContain(action);
    }
    expect(session[PENDING_SELECTION]).toBeUndefined();
  } finally {
    await act(async () => { root.unmount(); });
    dialogMethods.forEach((key, index) => {
      const descriptor = descriptors[index];
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, key, descriptor);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, key);
    });
    vi.unstubAllGlobals();
  }
});
