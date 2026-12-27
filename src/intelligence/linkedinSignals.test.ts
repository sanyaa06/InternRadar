import { describe, expect, it, vi } from 'vitest';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates, importLinkedInCompanies } from './linkedinSignals';

describe('general LinkedIn startup signal capture', () => {
  it('classifies a product launch without requiring hiring keywords', () => {
    expect(classifyLinkedInSignal('Cedar Labs launched a new multilingual speech platform')).toBe('Product launch');
  });

  it('classifies funding and internship announcements', () => {
    expect(classifyLinkedInSignal('Cedar Labs raised a seed round')).toBe('Funding announcement');
    expect(classifyLinkedInSignal('We are hiring a summer 2027 software engineering intern')).toBe('Internship announcement');
  });

  it('distinguishes technical discussion and unrelated posts', () => {
    expect(classifyLinkedInSignal('Engineering deep dive: our API and backend architecture')).toBe('Engineering or technical discussion');
    expect(classifyLinkedInSignal('Enjoying my coffee in Bengaluru today')).toBe('Unrelated post');
  });

  it('extracts multiple named companies and keeps the post author separate', () => {
    const candidates = extractLinkedInCompanyCandidates({
      text: 'Cedar Labs launched a voice platform. Maple Systems partnered with Cedar Labs. Microsoft invested in the round.',
      authorName: 'Rina Rao',
      companyName: 'Cedar Labs',
      originalUrl: 'https://www.linkedin.com/posts/cedar_activity-123',
    });
    expect(candidates.map(item => item.name)).toContain('Cedar Labs');
    expect(candidates.some(item => item.name === 'Rina Rao')).toBe(false);
  });

  it('returns a company candidate for captured company metadata', () => {
    const candidates = extractLinkedInCompanyCandidates({ text: 'We launched a beta for developers', companyName: 'Knit' });
    expect(candidates[0]?.name).toBe('Knit');
    expect(candidates[0]?.role).toBe('Subject company');
  });

  it('returns resolved company IDs for direct navigation and preserves evidence', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'company-123', name: 'Cedar Labs', created: false,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const imported = await importLinkedInCompanies({
      text: 'Cedar Labs launched a new voice API',
      companyName: 'Cedar Labs',
      originalUrl: 'https://www.linkedin.com/posts/cedar_activity-123',
      publishedAt: '2026-12-27',
    }, [{ name: 'Cedar Labs', role: 'Author employer', evidence: 'Cedar Labs launched a new voice API' }], 'Product launch');
    expect(imported).toEqual([expect.objectContaining({
      companyId: 'company-123', name: 'Cedar Labs', created: false,
      evidence: 'Cedar Labs launched a new voice API', category: 'Product launch',
      sourceUrl: 'https://www.linkedin.com/posts/cedar_activity-123',
    })]);
    vi.unstubAllGlobals();
  });

  it('classifies historical Oasis internship experience and canonicalizes Oasis aliases', () => {
    const text = 'At Oasis.io, they brought me on as an intern for an AI evidence synthesis startup. I worked on API optimization, database query batching, LLM triage and caching across nine search providers.';
    expect(classifyLinkedInSignal(text)).toBe('Historical internship experience');
    const candidates = extractLinkedInCompanyCandidates({
      text,
      authorName: 'Yash Kumar Gola',
      companyName: 'Oasis.io',
      originalUrl: 'https://www.linkedin.com/posts/yash-kumar-gola_activity-123',
      externalLinks: ['https://www.oasisio.co'],
    });
    expect(candidates.map(candidate => candidate.name)).toEqual(['Oasis.io']);
  });

  it('rejects trailing verb fragments and deduplicates supported company names', () => {
    for (const text of [
      'Chai-found does product discovery for teams.',
      'Knit works with distributed engineering teams.',
      'Oasis.io operates an AI evidence synthesis platform.',
    ]) {
      const companyName = text.startsWith('Chai-found') ? 'Chai-found' : text.startsWith('Knit') ? 'Knit' : 'Oasis.io';
      const candidates = extractLinkedInCompanyCandidates({ text, companyName });
      expect(candidates.map(candidate => candidate.name)).not.toContain(text.split(' ')[0] + ' does');
      expect(candidates.map(candidate => candidate.name)).not.toContain(text.split(' ')[0] + ' works');
      expect(candidates.map(candidate => candidate.name)).not.toContain(text.split(' ')[0] + ' operates');
      expect(candidates.some(candidate => candidate.name === companyName)).toBe(true);
    }
  });

  it('classifies Chai-found as a general company mention and preserves source evidence', () => {
    const text = 'Chai-found does product discovery for teams. #SaaS #AI';
    expect(classifyLinkedInSignal(text)).toBe('General company mention');
    const candidates = extractLinkedInCompanyCandidates({ text, companyName: 'Chai-found', originalUrl: 'https://www.linkedin.com/posts/chai-found_activity-123' });
    expect(candidates.map(candidate => candidate.name)).toEqual(['Chai-found']);
    expect(candidates[0]?.evidence).toContain('Chai-found');
  });
});
