import type { Opportunity, OpportunityDraft, SaveResult } from '../types/opportunity';
import { classifyOpportunity } from '../utils/classify';
import { contentHash, isDuplicate, normalizePostUrl } from '../utils/duplicates';

const STORAGE_KEY = 'internradar_opportunities';

export async function getOpportunities(): Promise<Opportunity[]> {
  const result = await browser.storage.local.get(STORAGE_KEY);
  const stored = result[STORAGE_KEY];
  return Array.isArray(stored) ? (stored as Opportunity[]) : [];
}

export async function saveOpportunity(draft: OpportunityDraft): Promise<SaveResult> {
  const existing = await getOpportunities();
  const capturedAt = new Date().toISOString();
  const originalUrl = draft.originalUrl?.trim()
    ? normalizePostUrl(draft.originalUrl)
    : undefined;
  const hash = contentHash(draft.text);

  if (isDuplicate(existing, { originalUrl, contentHash: hash })) {
    return { saved: false, duplicate: true };
  }

  const opportunity: Opportunity = {
    ...draft,
    id: crypto.randomUUID?.() ?? `${Date.now()}-${hash}`,
    originalUrl,
    capturedAt,
    category: classifyOpportunity(draft.text),
    contentHash: hash,
  };

  await browser.storage.local.set({ [STORAGE_KEY]: [opportunity, ...existing] });
  return { saved: true, duplicate: false, opportunity };
}

export async function updateOpportunity(updated: Opportunity): Promise<void> {
  const existing = await getOpportunities();
  await browser.storage.local.set({
    [STORAGE_KEY]: existing.map((item) =>
      item.id === updated.id
        ? {
            ...updated,
            category: classifyOpportunity(updated.text),
            contentHash: contentHash(updated.text),
          }
        : item,
    ),
  });
}

export async function deleteOpportunity(id: string): Promise<void> {
  const existing = await getOpportunities();
  await browser.storage.local.set({
    [STORAGE_KEY]: existing.filter((item) => item.id !== id),
  });
}
