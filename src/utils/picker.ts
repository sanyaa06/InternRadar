export interface ActiveLinkedInTab {
  id?: number;
  url?: string;
}

export interface RuntimeMessageSenderLike {
  tab?: { id?: number };
}

export function isLinkedInTab(tab: ActiveLinkedInTab | undefined): tab is ActiveLinkedInTab & { id: number } {
  if (!tab?.id || !tab.url) return false;
  try {
    const host = new URL(tab.url).hostname;
    return host === 'linkedin.com' || host.endsWith('.linkedin.com');
  } catch {
    return false;
  }
}

export const LINKEDIN_CAPTURE_PATHS = ['feed', 'search', 'posts', 'in', 'jobs'] as const;

export function canConnectLinkedIn(url: string) {
  try {
    const page = new URL(url);
    return page.protocol === 'https:' && ['www.linkedin.com', 'linkedin.com'].includes(page.hostname) &&
      LINKEDIN_CAPTURE_PATHS.some(path => page.pathname === `/${path}` || page.pathname.startsWith(`/${path}/`));
  } catch {
    return false;
  }
}

export function linkedInConnectionFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/context invalidated|extension.*reload/i.test(message)) return 'reload';
  if (/receiving end does not exist|could not establish connection|message port closed/i.test(message)) return 'no-response';
  if (/cannot access|permission|not allowed/i.test(message)) return 'access';
  return 'connection';
}

export function createPickerActivationMessage() {
  return { type: 'ACTIVATE_POST_PICKER' };
}

export function createPickerCancellationMessage() {
  return { type: 'CANCEL_POST_PICKER' };
}

export function createSetPickerDebugMessage(enabled: boolean) {
  return { type: 'SET_POST_PICKER_DEBUG', enabled };
}

export function isLinkedInPostSelectedMessage(message: unknown): boolean {
  return Boolean(message && typeof message === 'object' &&
    (message as { type?: unknown }).type === 'LINKEDIN_POST_SELECTED');
}

export function isPickerCancelledMessage(message: unknown): boolean {
  return Boolean(message && typeof message === 'object' &&
    (message as { type?: unknown }).type === 'LINKEDIN_POST_PICKER_CANCELLED');
}

export function isSelectionFromActiveTab(
  sender: RuntimeMessageSenderLike,
  activeTabId: number | null,
): boolean {
  return activeTabId !== null && sender.tab?.id === activeTabId;
}

export interface RuntimeMessageEventLike {
  addListener(listener: (message: unknown, sender: RuntimeMessageSenderLike) => unknown): void;
  removeListener(listener: (message: unknown, sender: RuntimeMessageSenderLike) => unknown): void;
}

export function registerLinkedInSelectionListener(
  runtimeEvent: RuntimeMessageEventLike,
  getActiveTabId: () => number | null,
  handlers: { onSelected: () => void; onCancelled: () => void },
): () => void {
  const listener = (message: unknown, sender: RuntimeMessageSenderLike): unknown => {
    if (!isSelectionFromActiveTab(sender, getActiveTabId())) return false;
    if (isLinkedInPostSelectedMessage(message)) {
      handlers.onSelected();
      return true;
    }
    if (isPickerCancelledMessage(message)) {
      handlers.onCancelled();
      return true;
    }
    return false;
  };

  runtimeEvent.addListener(listener);
  return () => runtimeEvent.removeListener(listener);
}
