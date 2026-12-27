import { describe, expect, it } from 'vitest';
import {
  extractDates,
  extractDuration,
  extractHiringCompany,
  extractLocationAndMode,
  extractRoles,
  extractSkills,
  extractStipend,
  extractStructuredOpportunity,
} from './extractOpportunity';

describe('Phase 2 structured extraction', () => {
  it('extracts an explicit hiring company from Rupeek', () => {
    const text = 'We are hiring at Rupeek for a Full Stack Developer Intern. Join our team.';
    const result = extractHiringCompany(text, { text, companyName: 'Recruiter Labs' });
    expect(result?.value).toBe('Rupeek');
  });

  it('distinguishes author employer from an explicit hiring company', () => {
    const text = 'I work at Recruiter Labs. Our client Google is looking for AI Intern candidates.';
    const result = extractHiringCompany(text, { text, companyName: 'Recruiter Labs' });
    expect(result?.value).not.toBe('Recruiter Labs');
  });

  it('flags ambiguous or missing company names rather than guessing', () => {
    expect(extractHiringCompany('We are hiring multiple interns', { text: 'We are hiring multiple interns' })).toBeUndefined();
    expect(extractHiringCompany('Organization: Rupeek\nCompany: WeIntern', { text: 'Organization: Rupeek' })?.value).toBeUndefined();
  });

  it('extracts multiple advertised role titles', () => {
    const roles = extractRoles('Open roles: AI Intern, Full Stack Developer Intern, Python Developer Intern, Data Science Intern');
    expect(roles.length).toBeGreaterThanOrEqual(2);
  });

  it('extracts skills into required and preferred groups', () => {
    const result = extractSkills('Required: Python, SQL, React. Preferred: Docker and AWS');
    expect(result.required.some((item) => item.value === 'Python')).toBe(true);
    expect(result.required.some((item) => item.value === 'React')).toBe(true);
  });

  it('extracts stipend ranges and currencies', () => {
    const result = extractStipend('Stipend: INR 20,000–30,000 per month');
    expect(result?.minimum).toBe(20000);
    expect(result?.maximum).toBe(30000);
    expect(result?.currency).toBe('INR');
  });

  it('extracts duration', () => {
    expect(extractDuration('Duration: 6 months')?.value).toBe('6 months');
  });

  it('classifies remote hybrid and on-site work modes', () => {
    expect(extractLocationAndMode('Location: Bengaluru, remote').workMode.value).toBe('Remote');
    expect(extractLocationAndMode('Hybrid role in Delhi').workMode.value).toBe('Hybrid');
    expect(extractLocationAndMode('On-site role in Mumbai').workMode.value).toBe('On-site');
  });

  it('extracts dates without inventing missing years', () => {
    const deadline = extractDates('Application deadline: December 20');
    expect(deadline.applicationDeadline?.value).toBe('December 20');
  });

  it('returns unknown company type and no fabricated metadata', () => {
    const result = extractStructuredOpportunity({ text: 'An unknown organisation is offering an internship.' });
    expect(result.companyType.value).toBe('Unknown');
    expect(result.hiringCompanyName).toBeUndefined();
  });

  it('extracts application emails and links', () => {
    const result = extractStructuredOpportunity({
      text: 'Apply at https://jobs.example.com/apply or email careers@example.com',
      externalLinks: ['https://jobs.example.com/apply'],
    });
    expect(result.applicationEmails.some((item) => item.value === 'careers@example.com')).toBe(true);
    expect(result.applicationUrls.some((item) => item.value === 'https://jobs.example.com/apply')).toBe(true);
  });

  it('does not classify incidental product and platform mentions as employers', () => {
    for (const product of ['Google Forms', 'Microsoft Excel', 'AWS', 'GitHub', 'LinkedIn']) {
      const result = extractStructuredOpportunity({ text: `Apply using ${product}. We are hiring interns.` });
      expect(result.hiringCompanyName?.value).not.toBe(product.split(' ')[0]);
      expect(result.companyType.value).toBe('Unknown');
    }
  });

  it('does not infer startup or AI industry from WeIntern role names', () => {
    const text = 'We are hiring for Multiple Positions in WEINTERN. Roles: Artificial Intelligence Intern, Full Stack Web Developer Intern, Data Science & Analytics Intern, Python Developer Intern, Java Developer Intern.';
    const result = extractStructuredOpportunity({ text });
    expect(result.companyType.value).toBe('Unknown');
    expect(result.industry.some((item) => item.value === 'AI')).toBe(false);
  });

  it('rejects historical Oasis narrative as an active role and extracts technical domains', () => {
    const text = 'At Oasis.io, a US-based AI evidence synthesis startup, they brought me on as an intern. It was not a standard internship. I improved API optimization with 2 batched queries, LLM triage, caching, nine search providers, provider abstraction, deduplication, rate limiting and backoff with Celery and Redis workers, ACID transactions, observability, production reliability and automated testing.';
    const result = extractStructuredOpportunity({ text, companyName: 'Oasis.io', originalUrl: 'https://www.linkedin.com/posts/yash-kumar-gola_activity-123' });
    expect(result.roleTitles).toEqual([]);
    expect(result.hiringCompanyName).toBeUndefined();
    expect(result.location?.value).toBe('United States');
    expect(result.technicalDomains.map(field => String(field.value))).toEqual(expect.arrayContaining([
      'AI/ML', 'API optimization', 'Database optimization', 'Information retrieval', 'Caching',
      'Background processing', 'Observability', 'Software testing', 'Backend', 'Production engineering',
    ]));
  });

  it('does not infer hiring or strong technology stacks from a Chai-found general mention', () => {
    const text = 'Chai-found does product discovery for teams. #SaaS #AI';
    const result = extractStructuredOpportunity({ text, companyName: 'Chai-found', originalUrl: 'https://www.linkedin.com/posts/chai-found_activity-123' });
    expect(result.hiringCompanyName).toBeUndefined();
    expect(result.industry.find(field => field.value === 'SaaS')?.confidence).toBe('low');
    expect(result.technicalDomains.find(field => field.value === 'AI/ML')?.confidence).toBe('low');
  });
});
