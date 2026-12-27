// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import {
  isExtensionContextInvalidatedError,
  removeInternRadarDomArtifacts,
} from './contentLifecycle';

describe('content-script lifecycle cleanup', () => {
  it('recognizes Chrome extension invalidation failures', () => {
    expect(isExtensionContextInvalidatedError(new Error('Extension context invalidated.'))).toBe(true);
    expect(isExtensionContextInvalidatedError(new Error('Could not establish connection. Receiving end does not exist.'))).toBe(true);
    expect(isExtensionContextInvalidatedError(new Error('ordinary extraction failure'))).toBe(false);
  });

  it('removes stale buttons and attachment markers so reinjection can attach fresh UI', () => {
    document.body.innerHTML = '<article data-internradar-capture-attached="true"><button data-internradar-capture-button="true">Save</button></article>';
    removeInternRadarDomArtifacts();
    expect(document.querySelector('[data-internradar-capture-button]')).toBeNull();
    expect(document.querySelector('[data-internradar-capture-attached]')).toBeNull();
  });
});
