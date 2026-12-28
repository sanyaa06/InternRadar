// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { extractSelection, pendingSelection, PENDING_SELECTION, registerSelectionMenu, SELECTION_MENU, selectionPolicy } from './selectionCapture';

const pageUrl = 'https://example.test/careers/backend?job=123#apply';

it('classifies a labeled mixed listing and preserves source and alternatives', () => {
  const pending = pendingSelection({ pageUrl, selectionText: [
    'Company: Cedar Labs', 'Role: Backend Engineer', 'Employment type: Full-Time / Internship',
    'Location: Pune', 'Work mode: Hybrid', 'Requirements: Python or Java',
    'Duration: 3 months', 'Apply at hiring@cedar.example',
  ].join('\n') }, 17);
  expect(pending).toMatchObject({ url: pageUrl, tabId: 17, policy: 'confirm' });
  expect(extractSelection(pending).draft).toMatchObject({
    company: 'Cedar Labs', role: 'Backend Engineer', employmentType: 'Full-time / Internship',
    location: 'Pune', workMode: 'Hybrid', requirements: 'Python or Java', duration: '3 months',
    captureType: 'Opportunity',
  });
});

it('recognizes startup facts and keeps historical internships out of opportunities', () => {
  const startup = extractSelection(pendingSelection({ pageUrl, selectionText:
    'Company: Cedar Labs\nProduct: Document tooling\nIndustry: Enterprise software\nTeam size: 12\nYC batch: W25' }));
  expect(startup.draft).toMatchObject({ captureType: 'Company profile', company: 'Cedar Labs', teamSize: 12, ycBatch: 'W25' });
  const historical = extractSelection(pendingSelection({ pageUrl, selectionText: 'I interned at Cedar Labs. During my internship I worked as a Backend Engineer.' }));
  expect(historical.category).toBe('Historical internship experience');
  expect(historical.draft.captureType).toBe('Company signal');
  expect(historical.draft.role).toBeUndefined();
  const ambiguous = extractSelection(pendingSelection({ pageUrl, selectionText: 'Role: We worked improvements as Backend Engineer\nA general update.' }));
  expect(ambiguous.draft.role).toBeUndefined();
  expect(ambiguous.draft.company).toBeUndefined();
});

it('drops restricted text even when it comes from a frame', () => {
  for (const host of ['wellfound.com', 'www.ycombinator.com', 'news.ycombinator.com', 'workatastartup.com', 'www.linkedin.com']) {
    const pending = pendingSelection({ pageUrl: `https://${host}/jobs`, frameUrl: pageUrl, selectionText: 'Restricted text' });
    expect(pending).toMatchObject({ text: '', policy: 'restricted' });
  }
  expect(selectionPolicy('https://wellfound.com./jobs')).toBe('restricted');
  expect(selectionPolicy('chrome://extensions')).toBe('unsupported');
});

it('registers one selection menu and queues a preview even if the panel fails to open', async () => {
  let exists = false;
  const menu = {
    update: vi.fn(async () => { if (!exists) throw new Error('Missing'); }),
    create: vi.fn(() => { exists = true; }),
    onClicked: { addListener: vi.fn() },
  };
  const installed = { addListener: vi.fn() };
  const session = { set: vi.fn(async () => undefined) };
  const open = vi.fn(async () => { throw new Error('Unsupported'); });
  registerSelectionMenu({ contextMenus: menu, runtime: { onInstalled: installed }, storage: { session }, sidePanel: { open } } as unknown as Parameters<typeof registerSelectionMenu>[0]);
  const install = installed.addListener.mock.calls[0]![0];
  install();
  await Promise.resolve();
  install();
  await Promise.resolve();
  expect(menu.create).toHaveBeenCalledExactlyOnceWith({ id: SELECTION_MENU, title: 'Capture with InternRadar', contexts: ['selection'] });
  const click = menu.onClicked.addListener.mock.calls[0]![0];
  click({ menuItemId: SELECTION_MENU, pageUrl, selectionText: 'User-selected text' }, { id: 7, windowId: 4 });
  expect(open).toHaveBeenCalledWith({ windowId: 4 });
  expect(session.set).toHaveBeenCalledWith({ [PENDING_SELECTION]: expect.objectContaining({ url: pageUrl, tabId: 7, text: 'User-selected text' }) });
});
