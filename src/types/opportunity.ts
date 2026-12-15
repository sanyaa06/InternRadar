export const OPPORTUNITY_TYPES = [
  'Internship opening',
  'Job opening',
  'Startup announcement',
  'Funding announcement',
  'Hiring signal',
  'Networking opportunity',
  'Other',
] as const;

export type OpportunityType = (typeof OPPORTUNITY_TYPES)[number];

export interface OpportunityDraft {
  text: string;
  authorName?: string;
  authorProfileUrl?: string;
  companyName?: string;
  originalUrl?: string;
  sourcePageUrl?: string;
  externalLinks?: string[];
  publishedAt?: string;
}

export interface Opportunity extends OpportunityDraft {
  id: string;
  capturedAt: string;
  category: OpportunityType;
  contentHash: string;
  notes?: string;
}

export interface SaveResult {
  saved: boolean;
  duplicate: boolean;
  opportunity?: Opportunity;
}
