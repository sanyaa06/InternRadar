// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DailyRadar } from '../../entrypoints/sidepanel/DailyRadar';

it('requires explicit approval for the displayed discovery excerpt and opens without generating', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const settings = { mode: 'eco', enabled: false, time: '09:00', timezone: 'UTC', tavily_cap: 3,
    cooldown_days: 21, diversity_weight: 3, startup_only: true, ai_requests: 2, ai_tokens: 5000, ai_provider: 'auto' };
  const response = { settings, engine: 'langgraph', shortlist: null, career_excerpt: 'Target roles: Backend engineer',
    excerpt_hash: 'approved-version', day: '2026-12-28' };
  const fetcher = vi.fn(async (_input: string, request?: RequestInit) =>
    Response.json({ ...response, consent_current: request?.method === 'PUT' }));
  vi.stubGlobal('fetch', fetcher);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<DailyRadar records={[]} onOpen={() => undefined} onTrack={() => undefined} />); });
    expect(fetcher.mock.calls.every(([, request]) => request?.method === 'GET')).toBe(true);
    expect(container.querySelector('blockquote')?.textContent).toBe(response.career_excerpt);
    expect(container.querySelector('select option[value="deep"]')?.textContent).toBe('Deep Research');
    const approve = [...container.querySelectorAll('button')].find(button => button.textContent === 'Approve Gemini excerpt')!;
    await act(async () => { approve.click(); });
    expect(fetcher).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8000/api/v1/discovery/daily-radar/consent',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ provider: 'gemini', excerpt_hash: 'approved-version' }) }),
    );
    expect(container.textContent).toContain('Gemini · discovery planning · Approved');
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});

it('shows the manual estimate and keeps prior recommendations visible when refresh finds none', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    engine: 'langgraph', settings: { mode: 'smart' }, career_excerpt: 'Skills: Python', consent_current: false,
    search_remaining: 2, search_usage: { automatic: 3, manual: 0 },
    agent: { id: 'run', status: 'completed', diagnostics: { requested_mode: 'smart', mode: 'eco', shortlist_preserved: true } },
    shortlist: { status: 'completed', tavily_credits: 3, recommendations: [{
      id: 'sample', name: 'Sample Labs', first_seen: '2026-12-28', category: 'Startup',
    }] },
  })));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<DailyRadar records={[]} onOpen={() => undefined} onTrack={() => undefined} />); });
    expect(container.textContent).toContain('uses up to 2 Tavily credits');
    expect(container.textContent).toContain('Last run selected AI Discovery (Gemini + Groq) · Executed in Eco');
    expect(container.textContent).toContain('Your existing recommendations');
    expect(container.textContent).toContain('Sample Labs');
    expect(container.textContent).toContain('Review and approve career excerpt');
    const discover = [...container.querySelectorAll('button')].find(item => item.textContent === 'Discover new startups');
    expect(discover?.disabled).toBe(true)
    expect(container.textContent).toContain('Continue in Eco');
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});

it.each([['gemini', 'Gemini', 'Groq'], ['groq', 'Groq', 'Gemini']] as const)(
  'separates stale product entries and offers a %s-only run', async (provider, label, missing) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const company = { id: 'company', name: 'Harbor Systems', first_seen: '2026-12-28', category: 'Established enterprise' };
  const providerResponse = {
    engine: 'langgraph', settings: { mode: 'smart' }, day: '2026-12-28', search_remaining: 2,
    career_excerpt: 'Technical interests: observability', provider_consent: { gemini: provider === 'gemini', groq: provider === 'groq' },
    manual_ai_estimate: { max_attempts: 1, max_tokens: 5200, warnings: [], providers: [provider] },
    shortlist: { recommendations: [company] },
    emerging_products: [
      { ...company, entity_type: 'emerging product' },
      { id: 'bad-type', name: 'Mislabeled Company', entity_type: 'company' },
      { id: 'project', name: 'Trace viewer', entity_type: 'independent developer project' },
    ],
  };
  const fetcher = vi.fn(async (_url: string, _request?: RequestInit) => Response.json(providerResponse));
  vi.stubGlobal('fetch', fetcher);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<DailyRadar records={[]} onOpen={() => undefined} onTrack={() => undefined} />); });
    const companies = container.querySelector('section[aria-label="Company recommendations"]');
    const products = container.querySelector('section[aria-label="Emerging Products"]');
    expect(companies?.textContent).toContain('Harbor Systems');
    expect(products?.previousElementSibling).toBe(companies);
    expect(products?.textContent).toContain('Trace viewer');
    expect(products?.textContent).not.toMatch(/Harbor Systems|Mislabeled Company/);
    expect(container.textContent).toContain(`Career excerpt approval required for ${missing}.`);
    expect(container.textContent).toContain('1 AI attempt and up to');
    expect(fetcher.mock.calls.every(([, request]) => request?.method === 'GET')).toBe(true);
    const solo = [...container.querySelectorAll('button')].find(button => button.textContent === `Continue with ${label} only`)!;
    await act(async () => { solo.click(); });
    expect(fetcher.mock.calls.some(([url, request]) =>
      request?.method === 'POST' && url.includes('action=discover') && url.includes('mode=smart'))).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});
