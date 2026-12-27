import type { Opportunity, OpportunityDraft, SaveResult } from '../types/opportunity';
import { classifyOpportunity } from '../utils/classify';
import { contentHash, isDuplicate, normalizePostUrl } from '../utils/duplicates';
import { EXTRACTION_VERSION, extractStructuredOpportunity } from '../intelligence/extractOpportunity';
import { migrateOpportunityArray, reprocessOpportunity, OPPORTUNITY_SCHEMA_VERSION } from '../intelligence/migrate';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates } from '../intelligence/linkedinSignals';

const STORAGE_KEY = 'internradar_opportunities';
let storageMutationQueue: Promise<unknown> = Promise.resolve();

function serializedMutation<T>(operation: () => Promise<T>): Promise<T> {
  const run = storageMutationQueue.then(operation, operation);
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
    const originalUrl = draft.originalUrl?.trim() ? normalizePostUrl(draft.originalUrl) : undefined;
    const hash = contentHash(draft.text);

    if (isDuplicate(existing, { originalUrl, contentHash: hash })) {
      return { saved: false, duplicate: true };
    }

    const normalizedDraft = {
      ...draft,
      originalUrl,
      text: draft.text,
      signalCategory: classifyLinkedInSignal(draft.text),
      companyCandidates: extractLinkedInCompanyCandidates(draft),
    };
    const structured = extractStructuredOpportunity(normalizedDraft);
    const opportunity: Opportunity = {
      ...normalizedDraft,
      id: crypto.randomUUID?.() ?? `${Date.now()}-${hash}`,
      capturedAt,
      category: classifyOpportunity(draft.text),
      contentHash: hash,
      rawText: draft.text,
      extractionVersion: EXTRACTION_VERSION,
      schemaVersion: OPPORTUNITY_SCHEMA_VERSION,
      structured,
      userCorrections: {},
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
