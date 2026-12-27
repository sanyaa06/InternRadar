import type { Application, ApplicationContact, ApplicationDraft } from '../types/application';

export interface ProfessionalOutreachContact {
  id: string;
  name: string;
  title: string;
  category: string;
  emails: string[];
  profiles: string[];
  origin: string;
  evidence: { url: string | null }[];
  user_corrections?: Record<string, unknown>;
  merged_ids?: string[];
}

export function withOutreachContacts(draft: ApplicationDraft, selected: ProfessionalOutreachContact[]): ApplicationDraft {
  const contacts: ApplicationContact[] = selected.map(contact => ({
    professionalContactId: contact.id, name: contact.name, title: contact.title,
    email: contact.emails[0], profileUrl: contact.profiles[0],
    type: /founder/i.test(contact.category) ? 'Founder' : /recruiter|talent/i.test(contact.category) ? 'Recruiter' :
      contact.category === 'Hiring manager' ? 'Hiring manager' : 'Other',
    source: contact.origin.startsWith('User supplied') || Object.keys(contact.user_corrections ?? {}).length
      ? 'User supplied or corrected in Contact intelligence'
      : contact.evidence.find(item => item.url)?.url ?? contact.origin,
  }));
  const emails = [...new Set(selected.flatMap(contact => contact.emails))];
  const method = emails.length ? 'Email' : selected.some(contact =>
    contact.profiles.some(url => url.startsWith('https://www.linkedin.com/in/'))) ? 'LinkedIn DM' : draft.method;
  return { ...draft, contacts, emails, method,
    category: 'Cold outreach', status: 'Shortlisted' };
}

export function matchingContactApplications(records: Application[], contact: ProfessionalOutreachContact) {
  const ids = new Set([contact.id, ...contact.merged_ids ?? []]);
  return records.filter(record => record.contacts.some(item => item.professionalContactId && ids.has(item.professionalContactId)));
}
