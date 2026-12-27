import { describe, expect, it } from 'vitest';
import { blankApplication, createApplicationRepository } from './applications';
import { matchingContactApplications, withOutreachContacts } from './contactOutreach';

describe('contact intelligence handoff', () => {
  it('retains copied contact details and source IDs across reloads and contact deletion', async () => {
    let value: unknown;
    const repository = createApplicationRepository({
      async read() { return structuredClone(value); },
      async write(next) { value = structuredClone(next); },
    });
    const first = { id: 'contact-1', name: 'Sam Rao', title: 'CTO', category: 'CTO',
      emails: ['sam@example.com'], profiles: ['https://www.linkedin.com/in/sam-rao'],
      origin: 'Source-backed', evidence: [{ url: 'https://example.com/team' }] };
    const second = { ...first, id: 'contact-2', name: 'Mira Rao', emails: [], profiles: [] };
    const draft = withOutreachContacts({ ...blankApplication(), startupId: 'company-1', company: 'Example', role: 'Backend intern' }, [first, second]);
    const [application] = await repository.create([draft]);
    expect(application?.status).toBe('Shortlisted');
    expect(application?.contacts.map(item => item.professionalContactId)).toEqual(['contact-1', 'contact-2']);
    expect(application?.contacts[0]?.source).toBe('https://example.com/team');
    expect(application?.emails).toEqual(['sam@example.com']);
    // Tracker never needs to read the contact database after copying these fields.
    const stored = await repository.list();
    expect(stored[0]?.contacts[0]?.email).toBe('sam@example.com');
    expect(matchingContactApplications(stored, { ...second, merged_ids: ['contact-1'] })).toHaveLength(1);
    await expect(repository.create([draft])).rejects.toThrow('similar application');
  });
});
