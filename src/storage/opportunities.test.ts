// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getOpportunities, saveOpportunity } from './opportunities';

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
});
