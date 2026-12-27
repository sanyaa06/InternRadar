import { describe, expect, it } from 'vitest';
import type { Opportunity } from '@/src/types/opportunity';
import { migrateOpportunityArray, reprocessOpportunity, OPPORTUNITY_SCHEMA_VERSION } from './migrate';

function legacyOpportunity(): Opportunity {
  return {
    id: 'legacy-1',
    text: 'WeIntern is hiring Python Developer Intern at remote in Bengaluru.',
    capturedAt: '2026-12-10T10:30:00Z',
    category: 'Internship opening',
    contentHash: 'legacy-hash',
    rawText: 'WeIntern is hiring Python Developer Intern at remote in Bengaluru.',
    extractionVersion: '',
    schemaVersion: 1,
    structured: undefined as never,
    userCorrections: {},
    verificationStatus: 'unverified',
    aiEnrichmentStatus: 'not-analyzed',
    aiWarnings: [],
  };
}

describe('Phase 2 migration', () => {
  it('migrates legacy opportunities without changing ID or capture data', () => {
    const migrated = migrateOpportunityArray([legacyOpportunity()])[0]!;
    expect(migrated.id).toBe('legacy-1');
    expect(migrated.capturedAt).toBe('2026-12-10T10:30:00Z');
    expect(migrated.schemaVersion).toBe(OPPORTUNITY_SCHEMA_VERSION);
    expect(migrated.structured.roleTitles.length).toBeGreaterThan(0);
  });

  it('is idempotent', () => {
    const first = migrateOpportunityArray([legacyOpportunity()])[0]!;
    const second = migrateOpportunityArray([first])[0]!;
    expect(second).toEqual(first);
  });

  it('preserves manual corrections during reprocessing', () => {
    const legacy = legacyOpportunity();
    legacy.userCorrections = {
      hiringCompanyName: {
        value: 'WeIntern', confidence: 'high', evidence: ['User corrected'], method: 'manual-correction',
      },
    };
    const migrated = migrateOpportunityArray([legacy])[0]!;
    const reprocessed = reprocessOpportunity(migrated);
    expect(reprocessed.structured.hiringCompanyName?.value).toBe('WeIntern');
  });
});
