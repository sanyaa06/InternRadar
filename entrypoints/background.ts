import { canConnectLinkedIn } from '@/src/utils/picker';
import { applications, APPLICATION_STORAGE_KEY } from '@/src/storage/applications';
import { syncRadarTracker } from '@/src/intelligence/companyRadar';
import { getOpportunities, recaptureOpportunity, recoverInterruptedAnalyses, saveOpportunity, updateOpportunityIf } from '@/src/storage/opportunities';
import type { OpportunityDraft } from '@/src/types/opportunity';
import { mergeAIExtraction } from '@/src/intelligence/mergeAI';
import { analyzeWithBackend } from '@/src/intelligence/backendClient';
import { warningSeverity } from '@/src/intelligence/quality';
import { registerSelectionMenu } from '@/src/intelligence/selectionCapture';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates, importLinkedInCompanies } from '@/src/intelligence/linkedinSignals';

declare const chrome: typeof browser;

export default defineBackground(() => {
  registerSelectionMenu(browser);
  let trackerSync = Promise.resolve();
  const syncTracker = () => {
    trackerSync = trackerSync.then(() => applications.list()).then(syncRadarTracker).then(() => undefined).catch(() => undefined);
  };
  syncTracker();
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[APPLICATION_STORAGE_KEY]) syncTracker();
  });
  void recoverInterruptedAnalyses();
  const useToolbarPopup = () => {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => undefined);
  };
  useToolbarPopup();
  browser.runtime.onInstalled.addListener(useToolbarPopup);

  browser.runtime.onMessage.addListener((message: unknown) => {
    const recapture = message as { type?: string; id?: string; tabId?: number } | null;
    if ((recapture?.type === 'RECAPTURE_OPPORTUNITY' || recapture?.type === 'RETRY_LINKEDIN_AUTHOR') && typeof recapture.id === 'string' && typeof recapture.tabId === 'number') {
      const { id, tabId } = recapture;
      return (async () => {
        const record = (await getOpportunities()).find(item => item.id === id);
        if (!record?.originalUrl) return false;
        const reply = await browser.tabs.sendMessage(tabId, { type: 'RECAPTURE_LINKEDIN_POST', originalUrl: record.originalUrl }) as { draft?: OpportunityDraft };
        const draft = reply?.draft;
        if (recapture.type === 'RECAPTURE_OPPORTUNITY') return draft ? recaptureOpportunity(id, draft) : false;
        if (!draft?.linkedInAuthor?.originalProfileVerified || !draft.authorProfileUrl || !draft.authorName ||
            record.authorName?.trim().toLocaleLowerCase() !== draft.authorName.trim().toLocaleLowerCase()) return false;
        return updateOpportunityIf(id, item => item.originalUrl === record.originalUrl && item.authorName === record.authorName &&
          item.linkedInAuthor?.profileSource !== 'manual',
        item => ({ ...item, authorProfileUrl: draft.authorProfileUrl, linkedInAuthor: draft.linkedInAuthor }));
      })().catch(() => false);
    }
    if (isCaptureMessage(message)) {
      return saveOpportunity(message.draft).then(async (result) => {
        try {
          if (result.saved && result.opportunity) {
            const category = classifyLinkedInSignal(message.draft.text);
            if (category !== 'Unrelated post') {
              const companies = await importLinkedInCompanies(message.draft, extractLinkedInCompanyCandidates(message.draft), category);
              const company = companies.length === 1 ? companies[0] : undefined;
              if (company) await updateOpportunityIf(result.opportunity.id, item => !item.startupId,
                item => ({ ...item, startupId: company.companyId }));
            }
            const setting = await browser.storage.local.get('internradar_auto_ai');
            if (setting.internradar_auto_ai === true) {
              void analyzeStoredOpportunity(result.opportunity.id, false);
            }
          }
        } catch {
          // AI opt-in/storage failures must never turn a successful capture into a failed save.
        }
        return result;
      });
    }
    if (isReinjectMessage(message)) {
      return reinjectLinkedInContent(message.tabId);
    }
    if (isAIAnalyzeMessage(message)) {
      return analyzeStoredOpportunity(message.opportunityId, message.force);
    }
    return false;
  });
});

const reinjectionsInFlight = new Map<number, Promise<{ ok: boolean; reason?: string }>>();

function reinjectLinkedInContent(tabId: number): Promise<{ ok: boolean; reason?: string }> {
  const pending = reinjectionsInFlight.get(tabId);
  if (pending) return pending;
  const request = browser.tabs.get(tabId).then(tab => {
    if (!tab.url || !canConnectLinkedIn(tab.url)) throw new Error('Open a supported LinkedIn page before reconnecting.');
    return chrome.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/content.js'] });
  }).then(() => ({ ok: true })).catch((caught: unknown) => ({
    ok: false,
    reason: caught instanceof Error ? caught.message : 'Could not reinject the LinkedIn content script.',
  })).finally(() => reinjectionsInFlight.delete(tabId));
  reinjectionsInFlight.set(tabId, request);
  return request;
}

function isReinjectMessage(message: unknown): message is { type: 'REINJECT_LINKEDIN_CONTENT'; tabId: number } {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { type?: unknown; tabId?: unknown };
  return candidate.type === 'REINJECT_LINKEDIN_CONTENT' && typeof candidate.tabId === 'number';
}

function isCaptureMessage(message: unknown): message is { type: 'SAVE_OPPORTUNITY'; draft: OpportunityDraft } {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { type?: unknown; draft?: unknown };
  return candidate.type === 'SAVE_OPPORTUNITY' && !!candidate.draft;
}

function isAIAnalyzeMessage(message: unknown): message is { type: 'AI_ANALYZE_OPPORTUNITY'; opportunityId: string; force?: boolean } {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { type?: unknown; opportunityId?: unknown; force?: unknown };
  return candidate.type === 'AI_ANALYZE_OPPORTUNITY' &&
    typeof candidate.opportunityId === 'string' &&
    (candidate.force === undefined || typeof candidate.force === 'boolean');
}

const aiAnalysisInFlight = new Set<string>();

async function analyzeStoredOpportunity(opportunityId: string, force = false): Promise<{ ok: boolean; reason?: string }> {
  if (aiAnalysisInFlight.has(opportunityId)) {
    return { ok: false, reason: 'AI analysis is already in progress.' };
  }
  aiAnalysisInFlight.add(opportunityId);
  const requestId = crypto.randomUUID();

  try {
    const existing = await getOpportunities();
    const opportunity = existing.find((item) => item.id === opportunityId);
    if (!opportunity) return { ok: false, reason: 'Opportunity not found.' };
    const inputHash = opportunity.contentHash;
    const begun = await updateOpportunityIf(opportunityId, current =>
      current.contentHash === inputHash && current.capture?.capturedAt === opportunity.capture?.capturedAt, (current) => ({
      ...current, aiEnrichmentStatus: 'analyzing', aiRequestId: requestId,
      aiAnalysisStartedAt: new Date().toISOString(), aiWarnings: [],
    }));
    if (!begun) return { ok: false, reason: 'The opportunity changed before analysis began. Try again.' };

    const payload = await analyzeWithBackend({
      raw_post_text: opportunity.rawText ?? opportunity.text,
      author_metadata: { name: opportunity.authorName, profile_url: opportunity.linkedInAuthor?.originalProfileVerified ? opportunity.authorProfileUrl : undefined },
      company_metadata: { name: opportunity.companyName },
      original_permalink: opportunity.originalUrl,
      captured_application_links: opportunity.externalLinks ?? [],
      deterministic_extraction: opportunity.structured as unknown as Record<string, unknown>,
      force,
    });
    const applied = await updateOpportunityIf(opportunityId,
      (current) => current.aiRequestId === requestId && current.contentHash === inputHash,
      (current) => ({
        ...mergeAIExtraction(current, payload.structured, payload.warnings ?? []),
        aiWarningDetails: payload.warning_details,
        aiEnrichmentStatus: current.capture?.completeness === 'possibly-truncated' ||
          (payload.warning_details ?? payload.warnings?.map(message => ({ severity: warningSeverity(message) })))
            ?.some(warning => warning.severity !== 'info') ? 'needs-review' : 'ai-enriched',
        aiAnalyzedAt: new Date().toISOString(), aiRequestId: undefined,
        aiProvider: payload.provider, aiModel: payload.model,
        aiExtractionVersion: payload.extraction_version,
      }));
    return applied ? { ok: true } : { ok: false, reason: 'Opportunity changed or was deleted while analysis was running; the stale result was discarded.' };
  } catch (caught) {
    const reason = caught instanceof Error ? caught.message : 'AI analysis failed.';
    await updateOpportunityIf(opportunityId, (current) => current.aiRequestId === requestId, (current) => ({
      ...current, aiEnrichmentStatus: 'analysis-failed', aiRequestId: undefined, aiWarnings: [reason],
    }));
    return { ok: false, reason };
  } finally {
    aiAnalysisInFlight.delete(opportunityId);
  }
}
