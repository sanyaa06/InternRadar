import { describe, expect, it } from 'vitest';
import type { Opportunity } from '@/src/types/opportunity';
import { mergeAIExtraction } from './mergeAI';
import { extractStructuredOpportunity } from './extractOpportunity';

function opportunity(): Opportunity {
  return {
    id: '1', text: 'WeIntern is hiring a Python Developer Intern. Apply at https://jobs.example.com/apply',
    rawText: 'WeIntern is hiring a Python Developer Intern. Apply at https://jobs.example.com/apply',
    capturedAt: '2026-12-17T10:00:00Z', category: 'Internship opening', contentHash: 'abc',
    extractionVersion: 'phase2-v1', schemaVersion: 2,
    structured: {
      companyType: { value: 'Unknown', confidence: 'low', evidence: [], method: 'test' },
      industry: [], roleTitles: [], technicalDomains: [], requiredSkills: [], preferredSkills: [], eligibilityRequirements: [],
      workMode: { value: 'Unknown', confidence: 'low', evidence: [], method: 'test' }, applicationUrls: [], applicationEmails: [], applicationMethods: [],
      extractionConfidence: 'low', supportingEvidence: [], extractionNotes: [],
    },
    userCorrections: {}, verificationStatus: 'unverified', aiEnrichmentStatus: 'not-analyzed', aiWarnings: [],
  };
}

describe('Phase 2B AI merge', () => {
  it('clears an offline Google employer guess supported only by a Google Forms mention', () => {
    const text = 'Student Research Internships are open. Apply through Google Forms.';
    const record = { ...opportunity(), text, rawText: text, structured: extractStructuredOpportunity({ text }) };
    expect(record.structured.hiringCompanyName?.value).toBe('Google');
    const result = mergeAIExtraction(record, { hiring_company_name: null }, []);
    expect(result.structured.hiringCompanyName).toBeUndefined();
    expect(result.structured.companyType.value).toBe('Unknown');
  });
  it('merges evidence-backed hiring company and roles', () => {
    const merged = mergeAIExtraction(opportunity(), {
      hiring_company_name: { value: 'WeIntern', confidence: 'high', evidence: ['WeIntern is hiring'], method: 'ai' },
      role_titles: [{ id: 'role-1', title: 'Python Developer Intern', confidence: 'high', evidence: ['Python Developer Intern'] }],
    }, []);
    expect(merged.structured.hiringCompanyName?.value).toBe('WeIntern');
    expect(merged.structured.roleTitles[0]?.title).toBe('Python Developer Intern');
  });

  it('does not merge invented application URLs', () => {
    const merged = mergeAIExtraction(opportunity(), {
      application_urls: [{ value: 'https://invented.example.com/apply', confidence: 'high', evidence: [], method: 'ai' }],
    }, []);
    expect(merged.structured.applicationUrls.map(field => field.value)).toEqual(['https://jobs.example.com/apply']);
  });

  it('preserves manual corrections', () => {
    const record = opportunity();
    record.userCorrections = { hiringCompanyName: { value: 'Correct Company', confidence: 'high', evidence: [], method: 'manual-correction' } };
    const merged = mergeAIExtraction(record, {
      hiring_company_name: { value: 'Wrong Company', confidence: 'high', evidence: ['Wrong Company'], method: 'ai' },
    }, []);
    expect(merged.structured.hiringCompanyName).toBe(record.structured.hiringCompanyName);
  });

  it('rejects role evidence that is absent from the captured text', () => {
    const merged = mergeAIExtraction(opportunity(), {
      role_titles: [{ id: 'role-1', title: 'Java Intern', confidence: 'high', evidence: ['Java Intern'] }],
    }, []);
    expect(merged.structured.roleTitles).toEqual([]);
  });

  it('clears invalid historical Oasis role, location and opening fields', () => {
    const text = 'At Oasis.io, a US-based AI evidence synthesis startup, they brought me on as an intern. It was not a standard internship.';
    const record = { ...opportunity(), text, rawText: text, category: 'Technical experience' as const,
      structured: extractStructuredOpportunity({ text, companyName: 'Oasis.io', originalUrl: 'https://www.linkedin.com/posts/yash_activity-123' }) };
    const merged = mergeAIExtraction(record, {
      hiring_company_name: null,
      location: null,
      role_titles: [],
      opportunity_category: { value: 'Internship opening', confidence: 'high', evidence: ['they brought me on as an intern'], method: 'ai' },
    }, []);
    expect(merged.category).toBe('Technical experience');
    expect(merged.structured.hiringCompanyName).toBeUndefined();
    expect(merged.structured.location?.value).not.toBe('d them with 2 batched queries');
    expect(merged.structured.roleTitles).toEqual([]);
  });

  it('clears AI hiring and strong hashtag claims for a general Chai-found mention', () => {
    const text = 'Chai-found does product discovery for teams. #SaaS #AI';
    const record = { ...opportunity(), text, rawText: text, category: 'Other' as const,
      structured: extractStructuredOpportunity({ text, companyName: 'Chai-found', originalUrl: 'https://www.linkedin.com/posts/chai-found_activity-123' }) };
    const merged = mergeAIExtraction(record, {
      hiring_company_name: { value: 'Chai-found', confidence: 'high', evidence: ['Chai-found does product discovery'], method: 'ai' },
      industry: [],
      technical_domains: [],
      opportunity_category: { value: 'Other', confidence: 'high', evidence: ['Chai-found does product discovery'], method: 'ai' },
    }, []);
    expect(merged.structured.hiringCompanyName).toBeUndefined();
    expect(merged.category).toBe('Other');
  });
});
