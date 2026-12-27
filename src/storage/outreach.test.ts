import { describe, expect, it } from 'vitest';
import { createDraft, gmailCompose, recipients, templateDraft } from './outreach';

describe('Gmail outreach composition', () => {
  it('prefills Gmail manually and keeps recipient and subject editable', () => {
    const draft = createDraft({ company: 'Acme', role: 'Software Engineering', recipients: ['jobs@acme.test'], advertised: true });
    draft.to = 'jobs@acme.test';
    draft.subject = 'Summer 2027 internship inquiry';
    draft.body = 'Hello, I am interested.';
    const composed = gmailCompose(draft);
    expect(composed.url).toContain('mail.google.com');
    expect(composed.url).toContain('to=jobs%40acme.test');
    expect(composed.url).toContain('su=Summer+2027+internship+inquiry');
  });

  it('validates recipients and supports reusable templates', () => {
    expect(recipients('one@acme.test, two@acme.test')).toEqual(['one@acme.test', 'two@acme.test']);
    expect(() => recipients('not-an-email')).toThrow('Enter valid email addresses');
    const draft = createDraft({ company: 'Acme', contact: 'Jane', role: 'Backend Engineering' });
    draft.mode = 'template';
    const template = templateDraft(draft);
    expect(template.subject).toContain('Summer 2027');
    expect(template.body).toContain('Hi Jane');
  });

  it('uses LinkedIn product-launch context for speculative outreach', () => {
    const draft = createDraft({
      company: 'Cedar Labs', role: 'Software Engineering', advertised: false,
      purpose: 'Speculative outreach', linkedinSignalCategory: 'Product launch',
      linkedinPostText: 'Cedar Labs launched a voice API.',
      linkedinPostUrl: 'https://www.linkedin.com/posts/cedar_activity-123',
      linkedinEvidence: ['Cedar Labs launched a voice API'],
    });
    const template = templateDraft(draft);
    expect(template.body).toContain("recent product launch");
    expect(template.body).not.toContain('I applied');
    expect(template.subject).toContain('Summer 2027');
  });
});
