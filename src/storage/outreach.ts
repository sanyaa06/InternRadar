export const PURPOSES = ['Advertised internship', 'Speculative outreach', 'Founder or CTO outreach', 'Recruiter outreach',
  'Referral request', 'Follow-up introduction after applying', 'Follow-up', 'Recruiter reply'] as const;
export type OutreachPurpose = typeof PURPOSES[number];

export interface ComposeContext {
  company?: string;
  companyId?: string;
  role?: string;
  contact?: string;
  contactRole?: string;
  recipients?: string[];
  applicationId?: string;
  startupId?: string;
  opportunityId?: string;
  advertised?: boolean;
  applicationConfirmed?: boolean;
  applicationPlatform?: string;
  vacancyEvidence?: string;
  purpose?: OutreachPurpose;
  subject?: string;
  replyId?: string;
  account?: string;
  linkedinPostText?: string;
  linkedinPostUrl?: string;
  linkedinAuthor?: string;
  linkedinPublishedAt?: string;
  linkedinSignalCategory?: string;
  linkedinEvidence?: string[];
}
export interface OutreachDraft extends ComposeContext {
  id: string;
  createdAt: string;
  updatedAt: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  purpose: OutreachPurpose;
  mode: 'manual' | 'template' | 'ai';
  openedAt?: string;
}

const EMAIL = /^[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/i;

export function recipients(value: string) {
  if (/[\r\n]/.test(value)) throw new Error('Enter email addresses separated by commas.');
  const emails = value.split(/[,;]/).map(email => email.trim()).filter(Boolean);
  if (emails.length > 8 || emails.some(email => email.length > 254 || !EMAIL.test(email))) {
    throw new Error('Enter valid email addresses separated by commas.');
  }
  return [...new Set(emails)];
}

export function gmailCompose(draft: Pick<OutreachDraft, 'to' | 'cc' | 'subject' | 'body' | 'account'>) {
  const to = recipients(draft.to);
  if (!to.length) throw new Error('Enter a recipient before opening Gmail.');
  if (/[\r\n]/.test(draft.subject)) throw new Error('Use a single line for the subject.');
  const url = new URL('https://mail.google.com/mail/');
  url.search = new URLSearchParams({ view: 'cm', fs: '1', to: to.join(','), cc: recipients(draft.cc).join(','),
    su: draft.subject, body: draft.body }).toString();
  if (draft.account) url.searchParams.set('authuser', draft.account);
  const clipboard = url.href.length > 7000;
  if (clipboard) url.searchParams.delete('body');
  return { url: url.href, clipboard };
}

export function createDraft(context: ComposeContext): OutreachDraft {
  const at = new Date().toISOString();
  return { ...context, id: crypto.randomUUID(), createdAt: at, updatedAt: at,
    to: context.recipients?.[0] ?? '', cc: '', subject: context.subject ?? '', body: '',
    purpose: context.purpose ?? (context.advertised ? 'Advertised internship' : 'Speculative outreach'), mode: 'manual' };
}

export function templateDraft(draft: OutreachDraft, profile?: CareerProfile) {
  const career = profile?.career.local_template ? profile.career : undefined;
  const greeting = draft.contact ? `Hi ${draft.contact},` : 'Hello,';
  const place = draft.company || '[company]';
  const target = draft.role || (career && profile?.roles[0]);
  const role = target || 'the role';
  const goal = career?.opportunity_types[0]?.toLowerCase();
  const interest = target ? `opportunities in ${target}` : goal ? `${goal} opportunities` : 'career opportunities';
  const about = career?.current_role ? `My current role is ${career.current_role}.`
    : career?.degree && career.stage === 'Student' ? `I’m studying ${career.degree}${career.field_of_study ? ` in ${career.field_of_study}` : ''}.`
    : career?.degree ? `My degree is ${career.degree}${career.field_of_study ? ` in ${career.field_of_study}` : ''}.` : '';
  const advertised = draft.advertised && draft.purpose === 'Advertised internship';
  const followUp = draft.purpose === 'Follow-up' || draft.purpose === 'Recruiter reply';
  const appliedIntroduction = draft.applicationConfirmed === true && draft.purpose === 'Follow-up introduction after applying';
  const signalOpener = draft.linkedinSignalCategory === 'Product launch'
    ? `I was interested in ${place}'s recent product launch and would welcome an opportunity to contribute to the technical work behind it.`
    : draft.linkedinSignalCategory === 'Funding announcement'
      ? `I saw ${place}'s recent growth announcement and would be interested in discussing a potential technical internship opportunity as the team develops.`
      : draft.linkedinSignalCategory === 'Engineering or technical discussion'
        ? `I enjoyed learning about ${place}'s recent engineering discussion and would like to explore whether I could contribute through a technical internship.`
        : `I would like to learn about ${interest} at ${place}.`;
  const opener = appliedIntroduction ? `I applied for ${role} at ${place} through ${draft.applicationPlatform || 'the listed application channel'} and wanted to introduce myself.`
    : followUp ? 'Thanks for considering my note. [Add your response or follow-up here.]'
    : draft.purpose === 'Referral request' ? `Would you be comfortable pointing me to the right person for ${interest} at ${place}?`
      : advertised ? `I would like to apply for ${target || 'the advertised internship'} at ${place}.`
        : draft.linkedinPostText ? signalOpener : `I’m interested in ${interest} at ${place}.`;
  const extra = [about, career && availability(career) ? `Availability: ${availability(career)}` : ''].filter(Boolean).join('\n');
  const signature = career?.signature || career?.full_name || career?.display_name || '[Your name]';
  const links = [career?.github, career?.portfolio].filter(Boolean).join('\n');
  return {
    subject: draft.subject || (appliedIntroduction ? `Introduction after applying for ${role}` : followUp ? 'Following up on my note'
      : advertised ? `Application for ${target || 'the advertised internship'}` : target ? `Inquiry about ${target} opportunities` : 'Career opportunity inquiry'),
    body: [greeting, opener, extra, '[Add one relevant project and what you could contribute.]',
      ['Thank you for your time,', signature, links].filter(Boolean).join('\n')].filter(Boolean).join('\n\n'),
  };
}

interface DraftStorage {
  read(): Promise<OutreachDraft[]>;
  write(drafts: OutreachDraft[]): Promise<void>;
  lock<T>(work: () => Promise<T>): Promise<T>;
}
export function createDraftRepository(storage: DraftStorage) {
  return {
    list: () => storage.read(),
    save: (draft: OutreachDraft) => storage.lock(async () => {
      const saved = { ...draft, updatedAt: new Date().toISOString() };
      const drafts = await storage.read();
      await storage.write([saved, ...drafts.filter(item => item.id !== saved.id)]);
      return saved;
    }),
    remove: (id: string) => storage.lock(async () => {
      await storage.write((await storage.read()).filter(draft => draft.id !== id));
    }),
  };
}

const STORAGE_KEY = 'internradar_outreach_drafts';
export const outreachDrafts = createDraftRepository({
  async read() {
    const value = await browser.storage.local.get(STORAGE_KEY) as Record<string, unknown>;
    return Array.isArray(value[STORAGE_KEY]) ? value[STORAGE_KEY] as OutreachDraft[] : [];
  },
  async write(drafts) { await browser.storage.local.set({ [STORAGE_KEY]: drafts }); },
  async lock(work) { return await navigator.locks.request(STORAGE_KEY, work); },
});

export async function outreachApi<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:8000/api/v1/gmail${path}`, {
    method, signal: AbortSignal.timeout(45000),
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(typeof value.detail === 'string' ? value.detail : 'The Gmail operation could not be completed.');
  return value as T;
}

export interface GmailStatus {
  account: string | null;
  connected: boolean;
  periodic: boolean;
  interval: number;
  followup_days: number;
  last_sync: string | null;
  last_result: { inserted: number; requests: number; errors: string[]; cursor_recovered: boolean } | null;
  authorization_error: boolean;
  auth_error: string | null;
  configured: boolean;
  allow_email_ai: boolean;
}

export interface GmailMessage {
  id: string;
  thread_id: string;
  direction: 'sent' | 'received';
  date: string;
  subject: string;
  from: string[];
  to: string[];
  preview: string;
  classification: string;
  substantive: boolean;
  company?: string;
  role?: string;
  application_id?: string | null;
  suggested_status?: string;
  followup?: string;
  reviewed: boolean;
  action_required: boolean;
  confidence: 'high' | 'medium' | 'ambiguous' | 'unmatched';
  match_reasons: string[];
}

export async function gmailStatus() {
  return outreachApi<GmailStatus>('/status');
}

export async function gmailSync() {
  return outreachApi<GmailStatus['last_result']>('/sync', 'POST');
}

export async function gmailMessages(view = 'all', limit = 30) {
  return outreachApi<{ items: GmailMessage[]; total: number }>(`/messages?view=${encodeURIComponent(view)}&limit=${limit}`);
}

export async function gmailReview(messageId: string, action: 'link' | 'unlink' | 'confirm' | 'dismiss', applicationId?: string) {
  return outreachApi<GmailMessage>(`/messages/${encodeURIComponent(messageId)}`, 'PATCH', { action, application_id: applicationId });
}

export async function gmailContext(applications: unknown[]) {
  return outreachApi<{ applications: number }>('/context', 'PUT', { applications });
}

export async function gmailSettings(periodic: boolean, interval = 15, followupDays = 7) {
  return outreachApi<unknown>('/settings', 'PUT', { periodic, interval, followup_days: followupDays });
}
import { availability, type CareerProfile } from './careerProfile';
