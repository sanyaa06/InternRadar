// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Discover } from '../../entrypoints/sidepanel/Discover';

const oldRun = { id: 'old-run', search_id: 'old-search', query: 'voice AI', started: '2026-01-01', status: 'completed',
  sources: [], errors: [], processed: 0, discovered: 0, ai_requests: 0, cache_hits: 0 };
const newRun = { ...oldRun, id: 'new-run', search_id: 'new-search', query: 'fintech', started: '2026-01-02' };

function row(name: string) {
  return { id: name, name, description: 'Sourced company', signals: [], sources: ['manual'], reasons: [], missing: [],
    query_relevance: 93, match_type: 'direct' };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps the selected search results when an older request finishes later', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let sendOld: (response: Response) => void = () => { throw new Error('Old search was not requested'); };
  let historyReads = 0;
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/runs')) return Response.json(historyReads++ === 0 ? [oldRun] : [newRun, oldRun]);
    if (url.pathname.endsWith('/runs/old-run')) return Response.json(oldRun);
    if (url.pathname.endsWith('/runs/new-run')) return Response.json(newRun);
    if (url.searchParams.get('search_id') === 'old-search') {
      // Simulate a transport that delivers a late response even after cancellation.
      return new Promise<Response>(resolve => { sendOld = resolve; });
    }
    if (url.searchParams.get('search_id') === 'new-search') {
      return Response.json({ items: [row('Fintech match')], total: 1 });
    }
    if (url.pathname.endsWith('/search/status')) return Response.json({ providers: [] });
    if (url.pathname.endsWith('/preferences')) return Response.json(null);
    return Response.json([]);
  });
  vi.stubGlobal('fetch', fetcher);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<Discover records={[]} onTrack={() => undefined} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(fetcher.mock.calls.some(([url]) => url.includes('old-search'))).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    const latest = [...container.querySelectorAll('button')].find(button =>
      button.textContent === 'View results' && button.parentElement?.textContent?.includes('fintech'));
    expect(latest).toBeDefined();
    await act(async () => { latest?.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(container.textContent).toContain('Fintech match');
    await act(async () => { sendOld(Response.json({ items: [row('Old voice result')], total: 1 })); });
    expect(container.textContent).toContain('Fintech match');
    expect(container.textContent).not.toContain('Old voice result');
    expect(fetcher.mock.calls.some(([url]) => url.includes('/companies?') && !url.includes('search_id='))).toBe(false);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

it('groups the New view by stored company classifications and sends category filters', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/runs')) return Response.json([newRun]);
    if (url.pathname.endsWith('/runs/new-run')) return Response.json(newRun);
    if (url.pathname.endsWith('/search/status')) return Response.json({ providers: [] });
    if (url.pathname.endsWith('/preferences')) return Response.json(null);
    if (url.searchParams.has('new_run_id')) {
      const items = [{ ...row('Company A'), category: 'Startup' }, { ...row('Company B'), category: 'Unknown' }];
      const result = items.filter(item => !url.searchParams.has('category') || url.searchParams.get('category') === item.category);
      return Response.json({ items: result, total: result.length, category_counts: { Startup: 1, Unknown: 1 } });
    }
    return Response.json([]);
  });
  vi.stubGlobal('fetch', fetcher);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<Discover records={[]} onTrack={() => undefined} />); });
    const tab = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'New');
    expect(tab).toBeDefined();
    await act(async () => { tab?.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(container.querySelector('[aria-label="Startup"]')?.textContent).toContain('Company A');
    expect(container.querySelector('[aria-label="Unknown"]')?.textContent).toContain('Company B');
    const select = [...container.querySelectorAll('select')].find(element => element.parentElement?.textContent?.startsWith('Company category'))!;
    await act(async () => {
      select.value = 'Startup';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(fetcher.mock.calls.some(([url]) => url.includes('category=Startup'))).toBe(true);
    expect(container.querySelector('[aria-label="Unknown"]')).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
