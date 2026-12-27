import { describe, expect, it } from 'vitest';
import { extractStructuredOpportunity } from './extractOpportunity';
import { classifyLinks, formatStipend, warningSeverity } from './quality';

describe('Phase 2C extraction quality', () => {
  it('separates application, company, and technology destinations', () => {
    const links = classifyLinks({
      text: 'React.js / Vue.js.\nApply here: https://short.example/a\nCompany website: https://cedar.example\nDocs: https://react.dev',
      externalLinks: ['http://React', 'http://Vue', 'https://other.example'],
    });
    expect(links.map(link => link.kind)).toEqual(['unknown', 'application', 'company', 'technology']);
    expect(links.find(link => link.kind === 'application')?.url).toBe('https://short.example/a');
  });

  it('keeps alternatives, preferred skills and role mentions distinct', () => {
    const fields = extractStructuredOpportunity({ text: [
      'Role: Data Science Intern', 'Strong basics of HTML, CSS & JavaScript',
      'Understanding of React.js / Angular / Vue.js (any one)', 'Basic knowledge of Git & GitHub will be a plus',
    ].join('\n') });
    expect(fields.requiredSkills.map(skill => skill.value)).toEqual(['HTML', 'CSS', 'JavaScript']);
    expect(fields.preferredSkills.map(skill => skill.value)).toEqual(['Git', 'GitHub']);
    expect(fields.skillGroups?.[0]).toMatchObject({ type: 'any_of', minimumRequired: 1, skills: ['React.js', 'Angular', 'Vue.js'] });
  });

  it('keeps six explicit roles, a relative date, and an unpaid stipend', () => {
    const fields = extractStructuredOpportunity({ text: 'Company: Empover i-Tech Pvt. Ltd.\nRoles: Full Stack Developer Intern, Data Science Intern, AI Developer Intern, HR Intern, Business Development Executive Intern, Digital Marketing Intern\nLocation: Remote\nStart date: Immediately\nUnpaid internship.' });
    expect(fields.hiringCompanyName?.value).toBe('Empover i-Tech Pvt. Ltd');
    expect(fields.roleTitles).toHaveLength(6);
    expect(fields.location).toBeUndefined();
    expect(fields.workMode.value).toBe('Remote');
    expect(fields.startDate?.value).toBe('Immediately');
    expect(formatStipend(fields.stipend)).toBe('Unpaid');
  });

  it('formats equal bounds and classifies minor diagnostics', () => {
    expect(formatStipend({ currency: 'INR', minimum: 25000, maximum: 25000, period: 'month', confidence: 'high', evidence: [] })).toBe('₹25,000/month');
    expect(warningSeverity('An invalid application URL was removed')).toBe('info');
    expect(warningSeverity('No individual roles were extracted')).toBe('warning');
  });
});
