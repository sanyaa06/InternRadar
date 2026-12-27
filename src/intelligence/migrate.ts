import type { Opportunity, OpportunityDraft, StructuredFields, FieldEvidence } from '@/src/types/opportunity';
import { EXTRACTION_VERSION, extractStructuredOpportunity } from './extractOpportunity';
import { refineFields, warningSeverity } from './quality';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates } from './linkedinSignals';

export const OPPORTUNITY_SCHEMA_VERSION = 3;

function isStructured(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && 'roleTitles' in value && 'companyType' in value);
}

export function migrateOpportunity(record: Opportunity): Opportunity {
  const source = record.rawText?.trim()
    ? record.rawText
    : record.text ?? '';

  const draft: OpportunityDraft = {
    text: source,
    authorName: record.authorName,
    authorProfileUrl: record.authorProfileUrl,
    companyName: record.companyName,
    originalUrl: record.originalUrl,
    sourcePageUrl: record.sourcePageUrl,
    externalLinks: record.externalLinks,
    publishedAt: record.publishedAt,
    signalCategory: record.signalCategory ?? classifyLinkedInSignal(source),
    companyCandidates: record.companyCandidates ?? extractLinkedInCompanyCandidates({ text: source, companyName: record.companyName }),
  };

  const extracted = extractStructuredOpportunity(draft);
  const structured = isStructured(record.structured)
    ? record.schemaVersion === OPPORTUNITY_SCHEMA_VERSION ? record.structured : refineFields({ ...extracted, ...record.structured }, draft)
    : extracted;
  const corrected = { ...structured };
  for (const key of Object.keys(record.userCorrections ?? {})) {
    if (key in structured && key !== 'applicationUrls') {
      Object.assign(corrected, { [key]: record.structured?.[key as keyof StructuredFields] ?? record.userCorrections[key] });
    }
  }

  return {
    ...record,
    rawText: source,
    text: record.text ?? source,
    extractionVersion: record.extractionVersion || EXTRACTION_VERSION,
    schemaVersion: OPPORTUNITY_SCHEMA_VERSION,
    structured: corrected,
    userCorrections: record.userCorrections ?? {},
    verificationStatus: record.verificationStatus ?? 'unverified',
    aiEnrichmentStatus: record.schemaVersion !== OPPORTUNITY_SCHEMA_VERSION && record.aiEnrichmentStatus === 'needs-review' &&
      record.aiWarnings?.length && record.aiWarnings.every(warning => warningSeverity(warning) === 'info')
      ? 'ai-enriched' : record.aiEnrichmentStatus ?? 'not-analyzed',
    aiWarnings: record.aiWarnings ?? [],
  };
}

export function reprocessOpportunity(record: Opportunity): Opportunity {
  const source = record.rawText?.trim() ? record.rawText : record.text ?? '';
  const draft: OpportunityDraft = {
    text: source,
    authorName: record.authorName,
    authorProfileUrl: record.authorProfileUrl,
    companyName: record.companyName,
    originalUrl: record.originalUrl,
    sourcePageUrl: record.sourcePageUrl,
    externalLinks: record.externalLinks,
    publishedAt: record.publishedAt,
    signalCategory: record.signalCategory ?? classifyLinkedInSignal(source),
    companyCandidates: record.companyCandidates ?? extractLinkedInCompanyCandidates({ text: source, companyName: record.companyName }),
  };
  const extracted = extractStructuredOpportunity(draft);

  const corrections = record.userCorrections ?? {};
  const structured: StructuredFields = {
    ...extracted,
    ...(corrections.hiringCompanyName ? { hiringCompanyName: corrections.hiringCompanyName as FieldEvidence } : {}),
    ...(corrections.location ? { location: corrections.location as FieldEvidence } : {}),
    ...(corrections.workMode ? { workMode: corrections.workMode as FieldEvidence } : {}),
    ...(corrections.duration ? { duration: corrections.duration as FieldEvidence } : {}),
    ...(corrections.applicationDeadline ? { applicationDeadline: corrections.applicationDeadline as FieldEvidence } : {}),
  };

  return {
    ...record,
    rawText: source,
    extractionVersion: EXTRACTION_VERSION,
    schemaVersion: OPPORTUNITY_SCHEMA_VERSION,
    structured,
  };
}

export function migrateOpportunityArray(records: readonly unknown[]): Opportunity[] {
  return records.filter((item): item is Opportunity => Boolean(item && typeof item === 'object')).map((item) => {
    if (isStructured((item as Opportunity).structured)) {
      return migrateOpportunity(item as Opportunity);
    }
    return migrateOpportunity(item as Opportunity);
  });
}
