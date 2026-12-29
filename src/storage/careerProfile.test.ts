import { describe, expect, it } from 'vitest';
import { createExcerpt, terms, type CareerProfile } from './careerProfile';
import { createDraft, templateDraft } from './outreach';

const profile = {
  roles: ['Data engineering'], projects: [{ name: 'Sample Catalog', description: 'Built a data import.' }],
  career: {
    full_name: 'Casey Example', email: 'private@example.test', stage: 'Student', degree: 'Statistics',
    skills: ['SQL'], experience: [], availability: 'Immediately', opportunity_types: ['Internship'],
    github: 'https://example.test/code', portfolio: 'https://example.test/work', local_template: true,
  },
} as unknown as CareerProfile;

describe('local career personalization', () => {
  it('deduplicates typed skills and builds a reviewable excerpt without contact fields', () => {
    expect(terms('SQL, sql, \n Python')).toEqual(['SQL', 'Python']);
    const excerpt = createExcerpt(profile);
    expect(excerpt).toContain('Project: Sample Catalog');
    expect(excerpt).toContain('Skills: SQL');
    expect(excerpt).not.toContain(profile.career.email);
    expect(excerpt).not.toContain(profile.career.github);
  });

  it('uses local profile details only when explicitly enabled', () => {
    const draft = createDraft({ company: 'Sample Labs' });
    expect(templateDraft(draft, profile).body).toContain('Casey Example');
    expect(templateDraft(draft, profile).body).toContain('I’m studying Statistics');
    expect(templateDraft(draft, profile).body).toContain('Immediately');
    expect(templateDraft(draft, { ...profile, career: { ...profile.career, local_template: false } }).body).toContain('[Your name]');
    expect(templateDraft(draft).body).not.toContain('Casey Example');
  });
});
