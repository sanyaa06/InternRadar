export const CAPTURE_BUTTON_SELECTOR = '[data-internradar-capture-button="true"]';
export const CAPTURE_ATTACHED_ATTRIBUTE = 'data-internradar-capture-attached';

export function isExtensionContextInvalidatedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /extension context invalidated|receiving end does not exist|message port closed|chrome-extension:\/\/invalid/i.test(message);
}

export function removeInternRadarDomArtifacts(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>(CAPTURE_BUTTON_SELECTOR).forEach((button) => button.remove());
  root.querySelectorAll<HTMLElement>(`[${CAPTURE_ATTACHED_ATTRIBUTE}]`).forEach((post) => {
    post.removeAttribute(CAPTURE_ATTACHED_ATTRIBUTE);
  });
}
