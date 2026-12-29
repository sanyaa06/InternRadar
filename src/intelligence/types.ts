export type Confidence = 'high' | 'medium' | 'low';
export type VerificationStatus = 'unverified' | 'needs-review' | 'verified';

export interface FieldEvidence {
  value: unknown;
  confidence: Confidence;
  evidence: string[];
  method: string;
}

export interface OpportunityRole {
  id: string;
  title: string;
  confidence: Confidence;
  evidence: string[];
}

export interface StipendRange {
  minimum?: number;
  maximum?: number;
  currency?: string;
  period?: 'hour' | 'month' | 'year' | 'stipend' | 'unknown';
}

export interface StructuredOpportunity {
  hiringCompanyName?: FieldEvidence;
  authorEmployer?: FieldEvidence;
  companyType: FieldEvidence;
  industries: FieldEvidence[];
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
  stipend?: StipendRange & { confidence: Confidence; evidence: string[] };
  applicationUrls: FieldEvidence[];
  applicationEmails: FieldEvidence[];
  applicationMethods: FieldEvidence[];
  extractionConfidence: Confidence;
  supportingEvidence: string[];
  extractionVersion: string;
  extractionNotes: string[];
}
