import { describe, expect, it } from 'vitest';
import type { Opportunity } from '@/src/types/opportunity';
import { filterAndSortOpportunities } from './search';

const record = (id: string, company: string, domain: string, remote: string): Opportunity => ({
  id,
  text: 'Python internship',
  rawText: 'Python internship',
  capturedAt: '2026-12-10T10:30:00Z',
  category: 'Internship opening',
  contentHash: id,
  extractionVersion: 'phase2-v1',
  schemaVersion: 2,
  structured: {
    hiringCompanyName: { value: company, confidence: 'high', evidence: [], method: 'test' },
    companyType: { value: 'Startup', confidence: 'medium', evidence: [], method: 'test' },
    industry: [{ value: 'AI', confidence: 'medium', evidence: [], method: 'test' }],
    roleTitles: [{ id: 'role-1', title: 'Python Developer Intern', confidence: 'high', evidence: [] }],
    technicalDomains: [{ value: domain, confidence: 'medium', evidence: [], method: 'test' }],
    requiredSkills: [{ value: 'Python', confidence: 'medium', evidence: [], method: 'test' }],
    preferredSkills: [], eligibilityRequirements: [],
    workMode: { value: remote, confidence: 'high', evidence: [], method: 'test' },
    location: { value: 'Bengaluru', confidence: 'medium', evidence: [], method: 'test' },
    applicationUrls: [], applicationEmails: [], applicationMethods: [],
    extractionConfidence: 'high', supportingEvidence: [], extractionNotes: [],
  },
  userCorrections: {}, verificationStatus: 'unverified',
  aiEnrichmentStatus: 'not-analyzed', aiWarnings: [],
});

describe('Phase 2 search and filters', () => {
  it('searches company role and skill text', () => {
    const records = [record('1', 'Rupeek', 'Backend', 'Remote')];
    expect(filterAndSortOpportunities(records, { search: 'Rupeek', companyType: 'All', category: 'All', technicalDomain: 'All', workMode: 'All', industry: 'All', confidence: 'All', sort: 'recent' })).toHaveLength(1);
    expect(filterAndSortOpportunities(records, { search: 'Python', companyType: 'All', category: 'All', technicalDomain: 'All', workMode: 'All', industry: 'All', confidence: 'All', sort: 'recent' })).toHaveLength(1);
  });

  it('combines company type work mode domain and confidence filters', () => {
    const records = [record('1', 'Rupeek', 'Backend', 'Remote'), record('2', 'Google', 'AI/ML', 'Hybrid')];
    const result = filterAndSortOpportunities(records, { search: '', companyType: 'All', category: 'All', technicalDomain: 'Backend', workMode: 'Remote', industry: 'AI', confidence: 'high', sort: 'recent' });
    expect(result.map((item) => item.id)).toEqual(['1']);
  });
});
