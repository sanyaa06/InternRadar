import type { Opportunity, OpportunityDraft, SaveResult } from '../types/opportunity';
import { wellfoundListingKey } from '../intelligence/sourceCapture';
import { classifyOpportunity } from '../utils/classify';
import { contentHash, isDuplicate, normalizePostUrl } from '../utils/duplicates';
import { EXTRACTION_VERSION, extractStructuredOpportunity } from '../intelligence/extractOpportunity';
import { migrateOpportunityArray, reprocessOpportunity, OPPORTUNITY_SCHEMA_VERSION } from '../intelligence/migrate';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates } from '../intelligence/linkedinSignals';

const STORAGE_KEY = 'internradar_opportunities';
let storageMutationQueue: Promise<unknown> = Promise.resolve();

function serializedMutation<T>(operation: () => Promise<T>): Promise<T> {
  // The workspace, side panel and service worker can write the same records.
  const mutate = async (): Promise<T> => navigator.locks ? await navigator.locks.request(STORAGE_KEY, operation) : await operation();
  const run = storageMutationQueue.then(mutate, mutate);
  storageMutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

export async function getOpportunities(): Promise<Opportunity[]> {
  const result = await browser.storage.local.get(STORAGE_KEY);
  const stored = result[STORAGE_KEY];
  if (!Array.isArray(stored)) return [];

  // Keep reads side-effect free so a migration cannot race a storage mutation.
  return migrateOpportunityArray(stored);
}

export async function saveOpportunity(draft: OpportunityDraft): Promise<SaveResult> {
  return serializedMutation(async () => {
    const existing = await getOpportunities();
    const capturedAt = new Date().toISOString();
    const manualSource = Boolean(draft.captureType && draft.source && draft.source !== 'LinkedIn');
    const originalUrl = draft.originalUrl?.trim()
      ? manualSource ? draft.originalUrl.trim() : normalizePostUrl(draft.originalUrl)
      : undefined;
    const hash = contentHash(draft.text);

    const listing = draft.source === 'Wellfound' && originalUrl ? wellfoundListingKey(originalUrl) : undefined;
    const duplicate = existing.find(item => listing && item.originalUrl && wellfoundListingKey(item.originalUrl) === listing || (manualSource
      ? Boolean(originalUrl && (item.sourcePageUrl ?? item.originalUrl) === (draft.sourcePageUrl ?? originalUrl)
        && (!draft.selectionText || !item.selectionText || item.contentHash === hash))
      : isDuplicate([item], { originalUrl, contentHash: hash })));
    if (duplicate) {
      return { saved: false, duplicate: true, opportunity: duplicate };
    }

    const normalizedDraft = {
      ...draft,
      originalUrl,
      text: draft.text,
      signalCategory: classifyLinkedInSignal(draft.text),
      companyCandidates: extractLinkedInCompanyCandidates(draft),
    };
    const structured = extractStructuredOpportunity(normalizedDraft);
    const userCorrections: Opportunity['userCorrections'] = {};
    if (draft.sourceRole) {
      structured.roleTitles = [{ id: 'source-role', title: draft.sourceRole, confidence: 'high',
        evidence: [draft.sourceRole], method: 'manual' }];
    }
    if (draft.selectionText) {
      const manual = (value: string) => ({ value, confidence: 'high' as const, evidence: [value], method: 'manual-correction' });
      const skills = (value?: string) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean).map(manual);
      structured.hiringCompanyName = draft.companyName ? manual(draft.companyName) : undefined;
      structured.location = draft.location ? manual(draft.location) : undefined;
      structured.workMode = manual(draft.workMode || 'unknown');
      structured.duration = draft.sourceDuration ? manual(draft.sourceDuration) : undefined;
      structured.applicationEmails = draft.sourceApplicationEmail ? [manual(draft.sourceApplicationEmail)] : [];
      if (!structured.skillGroups?.length) structured.requiredSkills = skills(draft.technicalSkills);
      structured.preferredSkills = skills(draft.sourcePreferredSkills);
      for (const field of ['hiringCompanyName', 'roleTitles', 'location', 'workMode', 'duration', 'applicationEmails', 'requiredSkills', 'preferredSkills'] as const) {
        userCorrections[field] = structured[field] ?? null;
      }
    }
    const opportunity: Opportunity = {
      ...normalizedDraft,
      id: crypto.randomUUID?.() ?? `${Date.now()}-${hash}`,
      capturedAt,
      category: draft.selectionText ? draft.employmentType === 'Internship' ? 'Internship opening' : 'Job opening'
        : draft.source === 'Wellfound' ? draft.employmentType === 'Internship' ? 'Internship opening' : draft.employmentType === 'Full-time' ? 'Job opening' : 'Other'
        : classifyOpportunity(draft.text),
      contentHash: hash,
      rawText: draft.text,
      extractionVersion: EXTRACTION_VERSION,
      schemaVersion: OPPORTUNITY_SCHEMA_VERSION,
      structured,
      userCorrections,
      verificationStatus: 'unverified',
      aiEnrichmentStatus: 'not-analyzed',
      aiWarnings: [],
    };

    await browser.storage.local.set({ [STORAGE_KEY]: [opportunity, ...existing] });
    return { saved: true, duplicate: false, opportunity };
  });
}

export async function updateOpportunity(updated: Opportunity): Promise<void> {
  return serializedMutation(async () => {
    const existing = await getOpportunities();
    await browser.storage.local.set({
      [STORAGE_KEY]: existing.map((item) =>
        item.id === updated.id
          ? {
              ...updated,
              rawText: updated.rawText ?? updated.text,
              category: updated.text !== item.text
                ? classifyOpportunity(updated.text)
                : updated.category,
              contentHash: contentHash(updated.text),
              schemaVersion: OPPORTUNITY_SCHEMA_VERSION,
              extractionVersion: updated.extractionVersion || EXTRACTION_VERSION,
            }
          : item,
      ),
    });
  });
}

export async function updateOpportunityIf(
  id: string,
  predicate: (current: Opportunity) => boolean,
  update: (current: Opportunity) => Opportunity,
): Promise<boolean> {
  return serializedMutation(async () => {
    const existing = await getOpportunities();
    const index = existing.findIndex((item) => item.id === id);
    if (index < 0 || !predicate(existing[index]!)) return false;
    const next = [...existing];
    next[index] = update(existing[index]!);
    await browser.storage.local.set({ [STORAGE_KEY]: next });
    return true;
  });
}

export function recaptureOpportunity(id: string, draft: OpportunityDraft): Promise<boolean> {
  const original = draft.originalUrl && normalizePostUrl(draft.originalUrl);
  return updateOpportunityIf(id, current => Boolean(draft.text.trim() && original && current.originalUrl &&
    original === normalizePostUrl(current.originalUrl)), current => {
    const refreshed = reprocessOpportunity({
      ...current, ...draft, originalUrl: current.originalUrl, rawText: draft.text,
      contentHash: contentHash(draft.text), category: classifyOpportunity(draft.text),
      aiEnrichmentStatus: 'not-analyzed', aiRequestId: undefined, aiWarnings: [], aiWarningDetails: undefined,
      aiAnalyzedAt: undefined, aiProvider: undefined, aiModel: undefined, aiExtractionVersion: undefined,
    });
    for (const key of Object.keys(current.userCorrections)) {
      if (key in current.structured) Object.assign(refreshed.structured, { [key]: current.structured[key as keyof Opportunity['structured']] });
    }
    if (current.linkedInAuthor?.profileSource === 'manual') {
      refreshed.authorProfileUrl = current.authorProfileUrl;
      refreshed.linkedInAuthor = { ...current.linkedInAuthor, ...refreshed.linkedInAuthor,
        originalProfileVerified: false, profileSource: 'manual' };
    }
    if ('authorName' in current.userCorrections) refreshed.authorName = current.authorName;
    if ('hiringCompanyName' in current.userCorrections) refreshed.companyName = current.companyName;
    if ('category' in current.userCorrections) refreshed.category = current.category;
    return refreshed;
  });
}

export async function recoverInterruptedAnalyses(): Promise<number> {
  return serializedMutation(async () => {
    const existing = await getOpportunities();
    let recovered = 0;
    const next = existing.map((item) => {
      if (item.aiEnrichmentStatus !== 'analyzing' && item.aiEnrichmentStatus !== 'queued') return item;
      recovered += 1;
      return {
        ...item,
        aiEnrichmentStatus: 'analysis-failed' as const,
        aiRequestId: undefined,
        aiWarnings: ['The previous AI analysis was interrupted. Retry analysis when the backend is available.'],
      };
    });
    if (recovered) await browser.storage.local.set({ [STORAGE_KEY]: next });
    return recovered;
  });
}

export async function deleteOpportunity(id: string): Promise<void> {
  return serializedMutation(async () => {
    const existing = await getOpportunities();
    await browser.storage.local.set({
      [STORAGE_KEY]: existing.filter((item) => item.id !== id),
    });
  });
}

export async function reprocessStoredOpportunity(id: string): Promise<Opportunity | undefined> {
  return serializedMutation(async () => {
    const existing = await getOpportunities();
    let updated: Opportunity | undefined;
    const next = existing.map((item) => {
      if (item.id !== id) return item;
      updated = reprocessOpportunity(item);
      return updated;
    });
    if (updated) await browser.storage.local.set({ [STORAGE_KEY]: next });
    return updated;
  });
}
