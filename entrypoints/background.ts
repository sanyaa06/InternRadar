import { saveOpportunity } from '@/src/storage/opportunities';
import type { OpportunityDraft } from '@/src/types/opportunity';

declare const chrome: typeof browser;

export default defineBackground(() => {
  const enableActionSidePanel = async (): Promise<void> => {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  };

  void enableActionSidePanel();
  browser.runtime.onInstalled.addListener(() => void enableActionSidePanel());

  browser.runtime.onMessage.addListener((message: unknown) => {
    if (isCaptureMessage(message)) {
      return saveOpportunity(message.draft);
    }
    if (isReinjectMessage(message)) {
      return chrome.scripting.executeScript({
        target: { tabId: message.tabId },
        files: ['/content-scripts/content.js'],
      }).then(() => ({ ok: true })).catch((caught: unknown) => ({
        ok: false,
        reason: caught instanceof Error ? caught.message : 'Could not reinject the LinkedIn content script.',
      }));
    }
    return false;
  });
});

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
