import { describe, expect, it } from 'vitest';
import { buildManualCaptureDraft, captureEvidence, classifyEmployment, recognizeSource } from './sourceCapture';

describe('multi-platform source capture', () => {
  it('recognizes Wellfound job URLs', () => {
    const draft = buildManualCaptureDraft('https://wellfound.com/jobs/123456-engineering-intern');
    expect(draft.source).toBe('Wellfound');
    expect(draft.captureType).toBe('Opportunity');
    expect(draft.employmentType).toBe('Unknown');
  });

  it('recognizes YC company and job URLs', () => {
    expect(recognizeSource('https://www.ycombinator.com/companies/acme').source).toBe('Y Combinator');
    expect(recognizeSource('https://www.workatastartup.com/jobs/123').source).toBe('Y Combinator');
    expect(buildManualCaptureDraft('https://www.ycombinator.com/companies/acme').captureType).toBe('Company profile');
    expect(buildManualCaptureDraft('https://www.ycombinator.com/companies/acme/jobs/abc-engineer').captureType).toBe('Opportunity');
  });

  it('preserves YC profile facts as evidence without treating batch as stage', () => {
    const evidence = captureEvidence({
      url: 'https://www.ycombinator.com/companies/acme', source: 'Y Combinator',
      captureType: 'Company profile', company: 'Acme', productDescription: 'Builds developer tools',
      industry: 'B2B', teamSize: 12, ycBatch: 'W25', founders: 'A. Founder',
    });
    expect(evidence).toContain('YC batch: W25');
    expect(evidence).toContain('Team size: 12');
  });

  it('uses careers fallback and unsupported URLs for manual capture', () => {
    expect(buildManualCaptureDraft('https://jobs.example.com/careers/software-engineer').source).toBe('Company careers');
    expect(() => recognizeSource('javascript:alert(1)')).not.toThrow();
  });

  it('distinguishes internship, full-time and unknown employment', () => {
    expect(classifyEmployment('Software Engineering Intern')).toBe('Internship');
    expect(classifyEmployment('Full-time Backend Engineer')).toBe('Full-time');
    expect(classifyEmployment('Software Engineer')).toBe('Unknown');
  });
});

it('recognizes only this extension’s own workspace pages', async () => {
  const { radarCapture } = await import('./sourceCapture');
  const root = 'chrome-extension://example/';
  expect(radarCapture(root + 'workspace.html?page=Today', root).kind).toBe('workspace');
  expect(radarCapture('chrome-extension://different/workspace.html', root).kind).not.toBe('workspace');
});
