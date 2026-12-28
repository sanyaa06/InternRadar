// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteOpportunity, getOpportunities, recaptureOpportunity, saveOpportunity, updateOpportunityIf } from './opportunities';

describe('opportunity storage without a permalink', () => {
  let stored: Record<string, unknown>;

  beforeEach(() => {
    stored = {};
    vi.stubGlobal('browser', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: vi.fn(async (values: Record<string, unknown>) => {
            Object.assign(stored, values);
          }),
        },
      },
    });
  });

  it('saves an otherwise valid draft without originalUrl', async () => {
    const result = await saveOpportunity({
      text: 'We are hiring a summer intern',
      sourcePageUrl: 'https://www.linkedin.com/feed/',
      externalLinks: ['https://jobs.example.com/apply'],
    });

    expect(result.saved).toBe(true);
    expect(result.duplicate).toBe(false);

    const opportunities = await getOpportunities();
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0]?.originalUrl).toBeUndefined();
    expect(opportunities[0]?.sourcePageUrl).toBe('https://www.linkedin.com/feed/');
    expect(opportunities[0]?.externalLinks).toEqual(['https://jobs.example.com/apply']);
  });

  it('uses content hash to detect a duplicate without a permalink', async () => {
    await saveOpportunity({ text: 'We are hiring a summer intern' });
    const duplicate = await saveOpportunity({ text: 'we are hiring a summer intern' });

    expect(duplicate.saved).toBe(false);
    expect(duplicate.duplicate).toBe(true);
  });

  it('serializes concurrent saves without losing records', async () => {
    await Promise.all([
      saveOpportunity({ text: 'First distinct internship opportunity' }),
      saveOpportunity({ text: 'Second distinct internship opportunity' }),
    ]);
    expect(await getOpportunities()).toHaveLength(2);
  });

  it('deduplicates the same selection and keeps reviewed fields and distinct listings on a shared page', async () => {
    const originalUrl = 'https://example.test/careers?team=engineering';
    const draft = {
      source: 'Company careers', captureType: 'Opportunity', employmentType: 'Full-time / Internship',
      originalUrl, sourcePageUrl: originalUrl, text: 'Role: Engineer', selectionText: 'Role: Engineer',
      companyName: 'Cedar Labs', sourceRole: 'Backend Engineer', location: 'Pune',
    } as const;
    const first = await saveOpportunity(draft);
    expect(first.opportunity).toMatchObject({ category: 'Job opening', rawText: draft.selectionText,
      structured: { location: { value: 'Pune' }, roleTitles: [{ title: 'Backend Engineer' }] } });
    expect((await saveOpportunity(draft)).duplicate).toBe(true);
    expect((await saveOpportunity({ ...draft, text: 'Role: Analyst', selectionText: 'Role: Analyst' })).saved).toBe(true);
  });

  it('uses the Wellfound listing ID for deduplication and preserves reviewed roles and the original link', async () => {
    const originalUrl = 'https://wellfound.com/company/cedar/jobs/123-not-the-role?ref=feed';
    const draft = { source: 'Wellfound', captureType: 'Opportunity', text: 'Cedar Labs',
      companyName: 'Cedar Labs', originalUrl, sourcePageUrl: originalUrl } as const;
    const first = await saveOpportunity(draft);
    expect(first.opportunity?.structured.roleTitles).toEqual([]);
    const corrected = { id: 'reviewed-role', title: 'Backend Intern', confidence: 'high' as const, evidence: ['User confirmed'] };
    await updateOpportunityIf(first.opportunity!.id, () => true, item => ({
      ...item, structured: { ...item.structured, roleTitles: [corrected] }, userCorrections: { roleTitles: [corrected] },
    }));
    const duplicate = await saveOpportunity({ ...draft, originalUrl: 'https://www.wellfound.com/jobs/123-new-slug', sourceRole: 'Incorrect role' });
    expect(duplicate).toMatchObject({ duplicate: true, opportunity: { originalUrl, structured: { roleTitles: [corrected] } } });
  });

  it('recaptures only the same post and preserves corrections and relationships', async () => {
    const originalUrl = 'https://www.linkedin.com/feed/update/urn:li:activity:123/';
    const saved = (await saveOpportunity({ text: 'Original post', originalUrl })).opportunity!;
    const company = { value: 'Corrected employer', confidence: 'high' as const, evidence: [], method: 'manual-correction' };
    await updateOpportunityIf(saved.id, () => true, current => ({
      ...current, notes: 'Keep me', applicationId: 'future-1', aiRequestId: 'old',
      userCorrections: { hiringCompanyName: company }, structured: { ...current.structured, hiringCompanyName: company },
    }));
    expect(await recaptureOpportunity(saved.id, { text: 'Wrong post', originalUrl: originalUrl.replace('123', '456') })).toBe(false);
    expect(await recaptureOpportunity(saved.id, { text: 'Expanded post with details', originalUrl })).toBe(true);
    expect((await getOpportunities())[0]).toMatchObject({
      id: saved.id, capturedAt: saved.capturedAt, rawText: 'Expanded post with details', notes: 'Keep me',
      applicationId: 'future-1', aiRequestId: undefined, structured: { hiringCompanyName: company },
    });
  });

  it('does not recreate a record deleted during analysis', async () => {
    const saved = await saveOpportunity({ text: 'Delete me while analysis runs' });
    const id = saved.opportunity!.id;
    await deleteOpportunity(id);
    const applied = await updateOpportunityIf(id, () => true, (current) => ({ ...current, aiEnrichmentStatus: 'ai-enriched' }));
    expect(applied).toBe(false);
    expect(await getOpportunities()).toEqual([]);
  });

  it('discards an update when its request token is stale', async () => {
    const saved = await saveOpportunity({ text: 'Analyze this internship' });
    const id = saved.opportunity!.id;
    await updateOpportunityIf(id, () => true, (current) => ({ ...current, aiRequestId: 'new-request' }));
    const applied = await updateOpportunityIf(id, (current) => current.aiRequestId === 'old-request', (current) => ({ ...current, aiEnrichmentStatus: 'ai-enriched' }));
    expect(applied).toBe(false);
  });
});
