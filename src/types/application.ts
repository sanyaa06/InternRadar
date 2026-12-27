export const APPLICATION_STATUSES = ['Shortlisted', 'Preparing application', 'Applied', 'Contacted', 'Awaiting response', 'Response received', 'Assessment', 'Interview', 'Offer received', 'Accepted', 'Rejected', 'Withdrawn', 'Closed'] as const;
export const APPLICATION_SOURCES = ['Company careers', 'LinkedIn', 'Wellfound', 'Y Combinator', 'College placement', 'Referral', 'Cold email', 'Founder outreach', 'Other'] as const;
export const APPLICATION_METHODS = ['Career portal', 'Application form', 'Email', 'LinkedIn DM', 'Referral request', 'Comment', 'Other'] as const;
export const PRIORITIES = ['Low', 'Normal', 'High'] as const;
export const CONTACT_TYPES = ['Founder', 'Recruiter', 'Hiring manager', 'Referral', 'Other'] as const;
export const MANUAL_ACTIVITIES = ['Application submitted', 'Outreach sent', 'Follow-up sent', 'Response received', 'Assessment scheduled', 'Interview scheduled', 'Note added', 'Contact added'] as const;
export type ApplicationStatus = typeof APPLICATION_STATUSES[number];
export type ActivityType = typeof MANUAL_ACTIVITIES[number] | 'Application created' | 'Status changed' | 'Application archived' | 'Application restored';

export interface ApplicationContact {
  professionalContactId?: string;
  name?: string;
  title?: string;
  email?: string;
  profileUrl?: string;
  type: typeof CONTACT_TYPES[number];
  source?: string;
}

export interface ApplicationActivity {
  id: string;
  applicationId: string;
  type: ActivityType;
  timestamp: string;
  previousStatus?: ApplicationStatus;
  newStatus?: ApplicationStatus;
  metadata?: { note?: string; date?: string };
}

export interface ApplicationDraft {
  startupId?: string;
  opportunityId?: string;
  roleId?: string;
  company: string;
  role: string;
  category: 'Internship' | 'Job' | 'Cold outreach' | 'Referral' | 'Other';
  companyType?: string;
  source: typeof APPLICATION_SOURCES[number];
  method?: typeof APPLICATION_METHODS[number];
  applicationUrl?: string;
  emails: string[];
  originalUrl?: string;
  companyWebsite?: string;
  jobReferenceId?: string;
  location?: string;
  workMode?: string;
  compensation?: string;
  contacts: ApplicationContact[];
  status: ApplicationStatus;
  submittedDate?: string;
  firstOutreachDate?: string;
  lastContactDate?: string;
  followUpDate?: string;
  deadline?: string;
  assessmentDeadline?: string;
  interviewAt?: string;
  resumeVersion?: string;
  notes?: string;
  priority: typeof PRIORITIES[number];
  tags: string[];
  archived: boolean;
  gmailThreadIds?: string[];
  gmailMessageIds?: string[];
  recruiterEmails?: string[];
  correspondenceIds?: string[];
  lastCorrespondenceAt?: string;
}

export interface Application extends ApplicationDraft {
  id: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  activity: ApplicationActivity[];
}
