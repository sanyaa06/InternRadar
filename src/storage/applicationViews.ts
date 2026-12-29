import { APPLICATION_METHODS, PRIORITIES, type Application, type ApplicationDraft } from '../types/application';
import type { Opportunity } from '../types/opportunity';
import { formatStipend } from '../intelligence/quality';
import { blankApplication } from './applications';

export function fromOpportunity(opportunity: Opportunity, roleId?: string): ApplicationDraft {
  const fields = opportunity.structured;
  const value = (field?: { value: unknown }) => typeof field?.value === 'string' && !/^unknown$/i.test(field.value) ? field.value : undefined;
  const methods = fields.applicationMethods.map(value);
  const deadline = value(fields.applicationDeadline);
  return {
    ...blankApplication(), opportunityId: opportunity.id, roleId, startupId: opportunity.startupId,
    source: opportunity.source === 'Wellfound' || opportunity.source === 'Y Combinator' || opportunity.source === 'Company careers'
      ? opportunity.source : opportunity.sourcePageUrl || opportunity.originalUrl ? 'LinkedIn' : 'Other',
    company: value(fields.hiringCompanyName) ?? opportunity.companyName ?? '',
    role: fields.roleTitles.find(role => role.id === roleId)?.title ?? opportunity.sourceRole ?? '',
    category: opportunity.category === 'Internship opening' ? 'Internship' : opportunity.category === 'Job opening' ? 'Job' : 'Other',
    companyType: value(fields.companyType), location: value(fields.location), workMode: value(fields.workMode),
    compensation: formatStipend(fields.stipend), originalUrl: opportunity.originalUrl,
    applicationUrl: value(fields.applicationUrls[0]) ?? (opportunity.source === 'Wellfound' ? opportunity.originalUrl : undefined),
    emails: fields.applicationEmails.flatMap(field => value(field) ?? []),
    companyWebsite: opportunity.companyWebsite ?? fields.classifiedLinks?.find(link => link.kind === 'company')?.url,
    method: APPLICATION_METHODS.find(method => methods.includes(method)) ??
      (fields.applicationEmails.length ? 'Email' : methods.some(method => /comment/i.test(method ?? '')) ? 'Comment' : undefined),
    contacts: opportunity.authorName || opportunity.authorProfileUrl
      ? [{ name: opportunity.authorName, profileUrl: (opportunity.linkedInAuthor?.originalProfileVerified || opportunity.linkedInAuthor?.profileSource === 'manual') ? opportunity.authorProfileUrl : undefined, type: 'Other', source: 'Captured post author' }]
      : [],
    deadline: deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? deadline : undefined,
  };
}

export function localDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function addDays(date: string, days: number): string {
  const local = new Date(`${date}T12:00:00`);
  local.setDate(local.getDate() + days);
  return localDate(local);
}

const TERMINAL = ['Accepted', 'Rejected', 'Withdrawn', 'Closed'];
export function applicationIndicators(record: Application, now = new Date()) {
  const today = localDate(now);
  const active = !record.archived && !TERMINAL.includes(record.status);
  const awaiting = active && (['Applied', 'Contacted', 'Awaiting response'].includes(record.status) ||
    (['Shortlisted', 'Preparing application'].includes(record.status) && !!(record.submittedDate || record.firstOutreachDate)));
  const windowEnd = addDays(today, 7);
  return {
    active, awaiting,
    followUpDue: active && !!record.followUpDate && record.followUpDate <= today,
    followUpOverdue: active && !!record.followUpDate && record.followUpDate < today,
    deadlineOverdue: active && !record.submittedDate && !!record.deadline && record.deadline < today,
    upcomingDeadline: active && [record.submittedDate ? undefined : record.deadline, record.assessmentDeadline]
      .some(date => !!date && date >= today && date <= windowEnd),
    assessment: active && !!record.assessmentDeadline && record.assessmentDeadline >= today,
    interview: active && !!record.interviewAt && Date.parse(record.interviewAt) >= +now,
  };
}

export function applicationStats(records: Application[], now = new Date()) {
  const active = records.filter(record => applicationIndicators(record, now).active);
  return {
    Active: active.length,
    Shortlisted: active.filter(record => record.status === 'Shortlisted').length,
    Submitted: records.filter(record => !record.archived && (record.submittedDate || record.status === 'Applied' ||
      record.activity.some(event => event.type === 'Application submitted' || event.newStatus === 'Applied'))).length,
    'Awaiting response': active.filter(record => applicationIndicators(record, now).awaiting).length,
    'Follow-ups due': active.filter(record => applicationIndicators(record, now).followUpDue).length,
    Assessments: active.filter(record => applicationIndicators(record, now).assessment).length,
    Interviews: active.filter(record => applicationIndicators(record, now).interview).length,
    Offers: records.filter(record => !record.archived && ['Offer received', 'Accepted'].includes(record.status)).length,
  };
}

export interface ApplicationFilters {
  query?: string;
  status?: string;
  method?: string;
  companyType?: string;
  priority?: string;
  archive?: 'active' | 'archived' | 'all';
  due?: boolean;
  deadline?: boolean;
  sort?: 'updated' | 'applied' | 'company' | 'follow-up' | 'deadline' | 'priority';
}

export function filterApplications(records: Application[], filters: ApplicationFilters, now = new Date()): Application[] {
  const query = filters.query?.trim().toLowerCase();
  return records.filter(record => {
    const flags = applicationIndicators(record, now);
    if (filters.archive === 'active' && record.archived || filters.archive === 'archived' && !record.archived) return false;
    if (filters.status && record.status !== filters.status || filters.method && record.method !== filters.method ||
        filters.companyType && record.companyType !== filters.companyType || filters.priority && record.priority !== filters.priority ||
        filters.due && !flags.followUpDue || filters.deadline && !flags.upcomingDeadline) return false;
    return !query || [record.company, record.role, record.notes, ...record.tags, ...record.emails,
      ...record.contacts.flatMap(contact => [contact.name, contact.email])]
      .some(value => value?.toLowerCase().includes(query));
  }).sort((a, b) => {
    switch (filters.sort) {
      case 'company': return (a.company || '\uffff').localeCompare(b.company || '\uffff');
      case 'applied': return (b.submittedDate ?? '').localeCompare(a.submittedDate ?? '');
      case 'follow-up': return (a.followUpDate ?? '\uffff').localeCompare(b.followUpDate ?? '\uffff');
      case 'deadline': return (a.deadline ?? '\uffff').localeCompare(b.deadline ?? '\uffff');
      case 'priority': return PRIORITIES.indexOf(b.priority) - PRIORITIES.indexOf(a.priority);
      default: return b.updatedAt.localeCompare(a.updatedAt);
    }
  });
}
