import { describe, expect, it, vi } from 'vitest';
import type { Opportunity } from '../types/opportunity';
import { extractStructuredOpportunity } from '../intelligence/extractOpportunity';
import { blankApplication, createApplicationRepository, DuplicateApplicationError, migrateApplications } from './applications';
import { addDays, applicationIndicators, applicationStats, filterApplications, fromOpportunity } from './applicationViews';
import { deleteOpportunity, saveOpportunity, updateOpportunityIf } from './opportunities';
import { mergeAIExtraction } from '../intelligence/mergeAI';

function memoryStorage() {
  let state: unknown;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async read() { return structuredClone(state); },
    async write(value: unknown) { state = structuredClone(value); },
    exclusive<T>(work: () => Promise<T>) {
      const run = queue.then(work);
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

const fixture = () => {
  const text = 'Company: Cedar Labs\nRoles: Python Developer Intern, Java Developer Intern\nApply here: https://work.example/apply\nEmail hiring@example.com';
  return {
    id: 'opportunity-1', category: 'Internship opening', originalUrl: 'https://www.linkedin.com/posts/example_activity-123',
    text, structured: extractStructuredOpportunity({ text }),
  } as Opportunity;
};

describe('application repository', () => {
  it('creates and edits a manual cold outreach record without network access', async () => {
    const storage = memoryStorage();
    const repo = createApplicationRepository(storage);
    const [created] = await repo.create([{ ...blankApplication(), category: 'Cold outreach', source: 'Cold email',
      company: 'Cedar Labs', contacts: [{ name: 'Sam', type: 'Founder', email: 'sam@example.com' }] }]);
    const id = created!.id;
    expect(created).toMatchObject({ status: 'Shortlisted', role: '', opportunityId: undefined });
    await repo.update(id, { resumeVersion: 'SWE Resume v3', notes: 'Portfolio sent', firstOutreachDate: '2026-12-01' });
    await repo.update(id, {}, undefined, { type: 'Follow-up sent', note: 'Second message' });
    const [stored] = await createApplicationRepository(storage).list();
    expect(stored).toMatchObject({ resumeVersion: 'SWE Resume v3', notes: 'Portfolio sent' });
    expect(stored?.activity.map(event => event.type)).toEqual(['Application created', 'Outreach sent', 'Note added', 'Follow-up sent']);
    expect(new Set(stored?.activity.map(event => event.id)).size).toBe(4);
  });

  it('converts multiple roles atomically, detects duplicates, and preserves source snapshots', async () => {
    const repo = createApplicationRepository(memoryStorage());
    const opportunity = fixture();
    const drafts = opportunity.structured.roleTitles.map(role => fromOpportunity(opportunity, role.id));
    expect(drafts).toHaveLength(2);
    const created = await repo.create(drafts);
    expect(created.map(item => item.role)).toEqual(['Python Developer Intern', 'Java Developer Intern']);
    expect(created[0]).toMatchObject({ opportunityId: opportunity.id, applicationUrl: 'https://work.example/apply', emails: ['hiring@example.com'] });
    await expect(repo.create([{ ...blankApplication(), company: 'Unrelated' }, drafts[0]!])).rejects.toBeInstanceOf(DuplicateApplicationError);
    expect(await repo.list()).toHaveLength(2);
    await repo.create([drafts[0]!], true);
  });

  it('retains copied details after a source is reanalyzed and deleted', async () => {
    const data: Record<string, unknown> = {};
    vi.stubGlobal('browser', { storage: { local: {
      async get(key: string) { return { [key]: structuredClone(data[key]) }; },
      async set(values: Record<string, unknown>) { Object.assign(data, structuredClone(values)); },
    } } });
    try {
      const originalUrl = 'https://www.linkedin.com/feed/update/urn:li:activity:123/';
      const source = (await saveOpportunity({ text: fixture().text, originalUrl })).opportunity!;
      const repo = createApplicationRepository(memoryStorage());
      const [application] = await repo.create([fromOpportunity(source, source.structured.roleTitles[0]?.id)]);
      await updateOpportunityIf(source.id, () => true, current => mergeAIExtraction(current, {
        role_titles: [{ id: 'different-role', title: 'Java Developer Intern', confidence: 'high', evidence: ['Java Developer Intern'] }],
      }, []));
      expect((await repo.list())[0]?.role).toBe('Python Developer Intern');
      await deleteOpportunity(source.id);
      expect(Object.values(data)).toEqual([[]]);
      expect((await repo.list())[0]).toMatchObject({ id: application!.id, opportunityId: source.id,
        role: 'Python Developer Intern', originalUrl: source.originalUrl });
    } finally { vi.unstubAllGlobals(); }
  });

  it('serializes across repository instances and rejects stale full edits', async () => {
    const storage = memoryStorage();
    const first = createApplicationRepository(storage), second = createApplicationRepository(storage);
    const [[a], [b]] = await Promise.all([first.create([{ ...blankApplication(), company: 'A' }]), second.create([{ ...blankApplication(), company: 'B' }])]);
    expect(a?.id).not.toBe(b?.id);
    await Promise.all([first.update(a!.id, { status: 'Applied' }), second.update(a!.id, { notes: 'Updated' })]);
    await expect(second.update(a!.id, { notes: 'Stale form' }, a!.revision)).rejects.toThrow('changed');
    await first.update(a!.id, { status: 'Interview' });
    const archived = await second.update(a!.id, { archived: true });
    expect(archived.notes).toBe('Updated');
    expect(archived.activity.filter(event => event.type === 'Status changed').map(event => [event.previousStatus, event.newStatus]))
      .toEqual([['Shortlisted', 'Applied'], ['Applied', 'Interview']]);
    expect(archived.activity.at(-1)?.type).toBe('Application archived');
    await first.delete(a!.id);
    expect((await second.list()).map(item => item.id)).toEqual([b!.id]);
  });

  it('migrates legacy arrays idempotently and validates malformed fields', () => {
    const input = [{ id: 'a', company: ' Cedar ', status: 'invalid', applicationUrl: 'javascript:alert(1)',
      deadline: '2026-02-30', gmailThreadIds: ['thread-1'], activity: [{ applicationId: 'other' }] }, null];
    const records = migrateApplications(input);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ company: 'Cedar', status: 'Shortlisted', applicationUrl: undefined, gmailThreadIds: ['thread-1'], activity: [] });
    expect(records[0]?.deadline).toBeUndefined();
    expect(migrateApplications({ version: 1, records })).toEqual(records);
    expect(() => migrateApplications({ version: 2, records })).toThrow('Update InternRadar');
  });

  it('keeps a startup relationship after editing and allows separate outreach roles', async () => {
    const repo = createApplicationRepository(memoryStorage());
    const draft = { ...blankApplication(), startupId: 'startup-1', company: 'Cedar',
      category: 'Cold outreach' as const, companyWebsite: 'https://cedar.example/', role: 'Backend Intern' };
    const [first, second] = await repo.create([draft, { ...draft, role: 'Full Stack Intern' }]);
    expect(first?.status).toBe('Shortlisted');
    expect(second?.startupId).toBe(first?.startupId);
    expect(await repo.update(first!.id, { startupId: 'other', notes: 'Keep this' })).toMatchObject({
      startupId: 'startup-1', notes: 'Keep this',
    });
    await expect(repo.create([{ ...draft, company: 'Renamed Cedar' }])).rejects.toBeInstanceOf(DuplicateApplicationError);
  });

  it('derives dates, combined filters, and dashboard statistics using local time', async () => {
    const repo = createApplicationRepository(memoryStorage());
    const now = new Date(2026, 11, 26, 12);
    expect(addDays('2026-12-26', 7)).toBe('2027-01-02');
    const [due, late] = await repo.create([
      { ...blankApplication(), company: 'Cedar', role: 'Intern', status: 'Contacted', priority: 'High', method: 'Email',
        followUpDate: '2026-12-26', assessmentDeadline: '2026-12-30', interviewAt: '2026-12-29T14:00', tags: ['frontend'],
        contacts: [{ name: 'Sam', email: 'sam@example.com', type: 'Recruiter' }] },
      { ...blankApplication(), company: 'Oak', deadline: '2026-12-25', followUpDate: '2026-12-24' },
      { ...blankApplication(), company: 'Elm', status: 'Offer received', submittedDate: '2026-12-20' },
    ]);
    expect(applicationIndicators(due!, now)).toMatchObject({ followUpDue: true, followUpOverdue: false, awaiting: true });
    expect(applicationIndicators(late!, now)).toMatchObject({ deadlineOverdue: true, followUpOverdue: true });
    const records = await repo.list();
    expect(filterApplications(records, { query: 'sam@example.com', method: 'Email', priority: 'High', due: true, deadline: true }, now).map(item => item.id)).toEqual([due!.id]);
    expect(applicationStats(records, now)).toEqual({ Active: 3, Shortlisted: 1, Submitted: 1, 'Awaiting response': 1,
      'Follow-ups due': 2, Assessments: 1, Interviews: 1, Offers: 1 });
  });
});
