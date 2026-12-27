// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeWithBackend, checkBackendHealth } from './backendClient';

afterEach(() => vi.unstubAllGlobals());

describe('Phase 2B backend client', () => {
  it('sends only the analyze payload', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      structured: {}, warnings: [], extraction_confidence: 'low', provider: 'gemini', model: 'mock', extraction_version: 'phase2b-v1', cache_status: 'miss',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await analyzeWithBackend({ raw_post_text: 'Internship post', force: false });
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8000/api/v1/intelligence/analyze', expect.objectContaining({ method: 'POST' }));
  });

  it('reports backend health', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', ai_configured: false, provider: 'gemini', model: 'mock' }), { status: 200 })));
    await expect(checkBackendHealth()).resolves.toMatchObject({ ai_configured: false });
  });

  it('turns network failures into a backend unavailable error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await expect(analyzeWithBackend({ raw_post_text: 'Internship post' })).rejects.toThrow('InternRadar AI backend is unavailable');
  });
});
