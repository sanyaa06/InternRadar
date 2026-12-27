import { APPLICATION_METHODS, APPLICATION_SOURCES, APPLICATION_STATUSES, CONTACT_TYPES, MANUAL_ACTIVITIES, PRIORITIES, type ActivityType, type Application, type ApplicationActivity, type ApplicationDraft } from '../types/application';

export const APPLICATION_STORAGE_KEY = 'internradar_applications';
const SCHEMA_VERSION = 1;
const CATEGORIES = ['Internship', 'Job', 'Cold outreach', 'Referral', 'Other'] as const;
const ACTIVITY_TYPES = [...MANUAL_ACTIVITIES, 'Application created', 'Status changed', 'Application archived', 'Application restored'];

export function blankApplication(): ApplicationDraft {
  return { company: '', role: '', category: 'Internship', source: 'Other', emails: [], contacts: [],
    status: 'Shortlisted', priority: 'Normal', tags: [], archived: false };
}

export function applicationLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.hostname) return url.href;
  } catch { return undefined; }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.flatMap(item => string(item) ?? []))] : [];
}
function option<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return values.find(item => item === value);
}

function validateDraft(value: unknown): ApplicationDraft {
  const raw = object(value);
  const result = blankApplication();
  for (const key of ['startupId', 'opportunityId', 'roleId', 'companyType', 'jobReferenceId', 'location', 'workMode',
    'compensation', 'resumeVersion', 'notes', 'lastCorrespondenceAt'] as const) result[key] = string(raw[key]);
  for (const key of ['submittedDate', 'firstOutreachDate', 'lastContactDate', 'followUpDate', 'deadline', 'assessmentDeadline'] as const) {
    const input = string(raw[key]);
    const parsed = input && new Date(`${input}T00:00:00Z`);
    if (input && /^\d{4}-\d{2}-\d{2}$/.test(input) && parsed && Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === input) result[key] = input;
  }
  const interview = string(raw.interviewAt);
  if (interview && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(interview) && Number.isFinite(Date.parse(interview))) result.interviewAt = interview;
  for (const key of ['applicationUrl', 'originalUrl', 'companyWebsite'] as const) result[key] = applicationLink(raw[key]);
  for (const key of ['emails', 'tags', 'gmailThreadIds', 'gmailMessageIds', 'recruiterEmails', 'correspondenceIds'] as const) result[key] = strings(raw[key]);
  result.company = string(raw.company) ?? '';
  result.role = string(raw.role) ?? '';
  result.category = option(raw.category, CATEGORIES) ?? result.category;
  result.source = option(raw.source, APPLICATION_SOURCES) ?? result.source;
  result.method = option(raw.method, APPLICATION_METHODS);
  result.status = option(raw.status, APPLICATION_STATUSES) ?? result.status;
  result.priority = option(raw.priority, PRIORITIES) ?? result.priority;
  result.archived = raw.archived === true;
  result.contacts = Array.isArray(raw.contacts) ? raw.contacts.map(item => {
    const contact = object(item);
    return { professionalContactId: string(contact.professionalContactId), name: string(contact.name), title: string(contact.title), email: string(contact.email),
      profileUrl: applicationLink(contact.profileUrl), type: option(contact.type, CONTACT_TYPES) ?? 'Other',
      source: string(contact.source) };
  }).filter(contact => contact.name || contact.email || contact.profileUrl || contact.title) : [];
  return result;
}

export function migrateApplications(value: unknown): Application[] {
  const envelope = object(value);
  if (typeof envelope.version === 'number' && envelope.version > SCHEMA_VERSION) throw new Error('Update InternRadar to read these applications.');
  const records = Array.isArray(value) ? value : envelope.records;
  if (!Array.isArray(records)) return [];
  const seen = new Set<string>();
  return records.flatMap(entry => {
    const raw = object(entry);
    const id = string(raw.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const createdAt = string(raw.createdAt) ?? '1970-01-01T00:00:00.000Z';
    const activity = Array.isArray(raw.activity) ? raw.activity.flatMap(item => {
      const event = object(item);
      const eventId = string(event.id), timestamp = string(event.timestamp);
      const type = option(event.type, ACTIVITY_TYPES);
      if (!eventId || !timestamp || !type || event.applicationId !== id) return [];
      const metadata = object(event.metadata);
      return [{ id: eventId, applicationId: id, timestamp, type: type as ActivityType,
        previousStatus: option(event.previousStatus, APPLICATION_STATUSES), newStatus: option(event.newStatus, APPLICATION_STATUSES),
        metadata: event.metadata ? { note: string(metadata.note), date: string(metadata.date) } : undefined }];
    }) : [];
    return [{ ...validateDraft(raw), id, createdAt, updatedAt: string(raw.updatedAt) ?? createdAt,
      revision: Number.isSafeInteger(raw.revision) && Number(raw.revision) >= 0 ? Number(raw.revision) : 0, activity }];
  });
}

export interface ApplicationStorage {
  read(): Promise<unknown>;
  write(value: { version: number; records: Application[] }): Promise<void>;
  exclusive?<T>(work: () => Promise<T>): Promise<T>;
}

export function duplicateApplication(a: ApplicationDraft, b: ApplicationDraft): boolean {
  const normalize = (value?: string) => (value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const sameOpportunity = Boolean(a.opportunityId && a.opportunityId === b.opportunityId);
  if (sameOpportunity && a.roleId && b.roleId && a.roleId === b.roleId) return true;
  const sameRole = normalize(a.role) === normalize(b.role);
  if (!sameRole) return false;
  if (sameOpportunity) return true;
  if (a.startupId && a.startupId === b.startupId) return true;
  const sameCompany = Boolean(normalize(a.company) && normalize(a.company) === normalize(b.company));
  const sameReference = Boolean(normalize(a.jobReferenceId) && normalize(a.jobReferenceId) === normalize(b.jobReferenceId));
  const urlKey = (value?: string) => {
    const href = applicationLink(value);
    if (!href) return;
    const url = new URL(href);
    return url.origin + url.pathname.replace(/\/$/, '') + url.search;
  };
  const url = urlKey(a.applicationUrl);
  if (a.jobReferenceId && b.jobReferenceId && !sameReference) return false;
  return Boolean((sameCompany && (sameReference || normalize(a.role))) || (url && url === urlKey(b.applicationUrl)));
}

export class DuplicateApplicationError extends Error {}

export function createApplicationRepository(storage: ApplicationStorage) {
  let queue: Promise<unknown> = Promise.resolve();
  const list = async () => migrateApplications(await storage.read());
  const mutate = <T>(change: (records: Application[]) => T): Promise<T> => {
    const work = async () => {
      const records = await list();
      const result = change(records);
      await storage.write({ version: SCHEMA_VERSION, records });
      return result;
    };
    const run = queue.then(() => storage.exclusive ? storage.exclusive(work) : work());
    queue = run.catch(() => undefined);
    return run;
  };
  const event = (applicationId: string, type: ActivityType, timestamp: string,
    extra: Partial<Pick<ApplicationActivity, 'previousStatus' | 'newStatus' | 'metadata'>> = {}): ApplicationActivity =>
    ({ id: crypto.randomUUID(), applicationId, type, timestamp, ...extra });

  return {
    list,
    create(drafts: ApplicationDraft[], allowDuplicate = false) {
      return mutate(records => drafts.map(draft => {
        const clean = validateDraft(draft);
        if (!allowDuplicate && records.some(record => duplicateApplication(clean, record))) {
          throw new DuplicateApplicationError('A similar application already exists.');
        }
        const id = crypto.randomUUID(), now = new Date().toISOString();
        const application: Application = { ...clean, id, revision: 0, createdAt: now, updatedAt: now,
          activity: [event(id, 'Application created', now, { newStatus: clean.status })] };
        records.push(application);
        return application;
      }));
    },
    update(id: string, patch: Partial<ApplicationDraft>, revision?: number,
      manual?: { type: typeof MANUAL_ACTIVITIES[number]; note?: string }) {
      return mutate(records => {
        const index = records.findIndex(record => record.id === id);
        const current = records[index];
        if (!current) throw new Error('This application was deleted.');
        if (revision !== undefined && revision !== current.revision) throw new Error('This application changed. Close and reopen it before saving.');
        const next = validateDraft({ ...current, ...patch, startupId: current.startupId, opportunityId: current.opportunityId, roleId: current.roleId });
        const now = new Date().toISOString();
        const activity = [...current.activity];
        if (current.status !== next.status) activity.push(event(id, 'Status changed', now, { previousStatus: current.status, newStatus: next.status }));
        if (current.archived !== next.archived) activity.push(event(id, next.archived ? 'Application archived' : 'Application restored', now));
        const trackedDates = [
          ['submittedDate', 'Application submitted'], ['firstOutreachDate', 'Outreach sent'],
          ['assessmentDeadline', 'Assessment scheduled'], ['interviewAt', 'Interview scheduled'],
        ] as const;
        for (const [key, type] of trackedDates) {
          if (next[key] && next[key] !== current[key]) activity.push(event(id, type, now, { metadata: { date: next[key] } }));
        }
        if (next.notes && next.notes !== current.notes) activity.push(event(id, 'Note added', now, { metadata: { note: next.notes } }));
        for (const contact of next.contacts) {
          if (!current.contacts.some(old => contact.professionalContactId && old.professionalContactId === contact.professionalContactId ||
              old.email === contact.email && old.name === contact.name && old.profileUrl === contact.profileUrl)) {
            activity.push(event(id, 'Contact added', now, { metadata: { note: contact.name ?? contact.email ?? contact.profileUrl } }));
          }
        }
        if (manual) activity.push(event(id, manual.type, now, { metadata: { note: string(manual.note) } }));
        const updated = { ...current, ...next, revision: current.revision + 1, updatedAt: now, activity };
        records[index] = updated;
        return updated;
      });
    },
    delete(id: string) {
      return mutate(records => {
        const index = records.findIndex(record => record.id === id);
        if (index >= 0) records.splice(index, 1);
      });
    },
  };
}

export const applications = createApplicationRepository({
  async read() { return (await browser.storage.local.get(APPLICATION_STORAGE_KEY))[APPLICATION_STORAGE_KEY]; },
  async write(value) { await browser.storage.local.set({ [APPLICATION_STORAGE_KEY]: value }); },
  async exclusive(work) { return await navigator.locks.request(APPLICATION_STORAGE_KEY, work); },
});
