import type { CompanyCategory } from "@/src/intelligence/companyRadar";

export const OPPORTUNITY_TYPES = [
  'Internship opening',
  'Technical experience',
  'Future hiring intention',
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
  linkedInAuthor?: {
    originalProfileVerified: boolean;
    profileSource?: 'manual';
    companyUrl?: string;
    employer?: string;
    headline?: string;
    mentionedCompanies: string[];
    repostAuthors: { name?: string; profileUrl?: string; companyUrl?: string; commentary?: string }[];
  };
  companyName?: string;
  companyCategoryOverride?: CompanyCategory;
  originalUrl?: string;
  sourcePageUrl?: string;
  externalLinks?: string[];
  publishedAt?: string;
  source?: 'LinkedIn' | 'Wellfound' | 'Y Combinator' | 'Company careers' | 'Manual company import' | 'Manual opportunity import';
  captureType?: 'Opportunity' | 'Company profile' | 'Company signal' | 'Hiring signal' | 'Networking lead';
  employmentType?: 'Internship' | 'Full-time' | 'Part-time' | 'Contract' | 'Full-time / Internship' | 'Unknown';
  location?: string;
  workMode?: string;
  compensation?: string;
  requirements?: string;
  sourceRole?: string;
  startupId?: string;
  investigationId?: string;
  selectionText?: string;
  sourceDuration?: string;
  sourcePreferredSkills?: string;
  sourceApplicationEmail?: string;
  technicalSkills?: string;
  applicationInstructions?: string;
  companyWebsite?: string;
  applicationSubmitted?: boolean;
  sourceNotes?: string;
  productDescription?: string;
  industry?: string;
  teamSize?: number;
  ycBatch?: string;
  founders?: string;
  signalCategory?: string;
  companyCandidates?: { name: string; role: string; evidence: string; sourceUrl?: string }[];
  capture?: { characterCount: number; completeness: 'complete' | 'possibly-truncated' | 'unknown'; capturedAt: string };
  linkLabels?: Record<string, string>;
}

export type Confidence = 'high' | 'medium' | 'low';
export type VerificationStatus = 'unverified' | 'needs-review' | 'verified';
export type AIEnrichmentStatus = 'not-analyzed' | 'queued' | 'analyzing' | 'ai-enriched' | 'needs-review' | 'analysis-failed';

export interface FieldEvidence {
  value: unknown;
  confidence: Confidence;
  evidence: string[];
  method: string;
}

export interface OpportunityRole {
  id: string;
  title: string;
  method?: string;
  confidence: Confidence;
  evidence: string[];
}

export interface StipendRange {
  payment?: 'paid' | 'unpaid' | 'unspecified';
  minimum?: number;
  maximum?: number;
  currency?: string;
  period?: 'hour' | 'month' | 'year' | 'stipend' | 'unknown';
  confidence: Confidence;
  evidence: string[];
}

export interface StructuredFields {
  classifiedLinks?: { url: string; kind: 'application' | 'company' | 'technology' | 'social' | 'other' | 'unknown'; evidence: string[] }[];
  skillGroups?: { type: 'any_of' | 'all_of'; skills: string[]; minimumRequired: number; evidence: string; preferred?: boolean }[];
  mentionedSkills?: FieldEvidence[];
  hiringCompanyName?: FieldEvidence;
  authorEmployer?: FieldEvidence;
  companyType: FieldEvidence;
  industry: FieldEvidence[];
  roleTitles: OpportunityRole[];
  technicalDomains: FieldEvidence[];
  requiredSkills: FieldEvidence[];
  preferredSkills: FieldEvidence[];
  eligibilityRequirements: FieldEvidence[];
  location?: FieldEvidence;
  workMode: FieldEvidence;
  duration?: FieldEvidence;
  startDate?: FieldEvidence;
  recruitmentEvent?: { name: string; format?: 'Virtual' | 'In person'; date?: string; inferredYear: boolean; evidence: string };
  applicationDeadline?: FieldEvidence;
  stipend?: StipendRange;
  applicationUrls: FieldEvidence[];
  applicationEmails: FieldEvidence[];
  applicationMethods: FieldEvidence[];
  extractionConfidence: Confidence;
  supportingEvidence: string[];
  extractionNotes: string[];
}

export interface Opportunity extends OpportunityDraft {
  id: string;
  capturedAt: string;
  category: OpportunityType;
  contentHash: string;
  notes?: string;
  rawText: string;
  extractionVersion: string;
  schemaVersion: number;
  structured: StructuredFields;
  userCorrections: Record<string, unknown>;
  verificationStatus: VerificationStatus;
  aiEnrichmentStatus: AIEnrichmentStatus;
  aiExtractionVersion?: string;
  aiAnalyzedAt?: string;
  aiAnalysisStartedAt?: string;
  aiRequestId?: string;
  aiProvider?: string;
  aiModel?: string;
  aiWarnings: string[];
  aiWarningDetails?: { severity: 'info' | 'warning' | 'error'; message: string }[];
}

export interface SaveResult {
  saved: boolean;
  duplicate: boolean;
  opportunity?: Opportunity;
}
