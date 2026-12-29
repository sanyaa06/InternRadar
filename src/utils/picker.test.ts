// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import {
  createPickerActivationMessage,
  canConnectLinkedIn,
  linkedInConnectionFailure,
  createPickerCancellationMessage,
  isLinkedInTab,
  isLinkedInPostSelectedMessage,
  isPickerCancelledMessage,
  registerLinkedInSelectionListener,
  isSelectionFromActiveTab,
} from './picker';

describe('post picker workflow contracts', () => {
  it('creates the existing activation message', () => {
    expect(createPickerActivationMessage()).toEqual({ type: 'ACTIVATE_POST_PICKER' });
  });

  it('creates the cancellation message', () => {
    expect(createPickerCancellationMessage()).toEqual({ type: 'CANCEL_POST_PICKER' });
  });

  it('recognizes only LinkedIn tabs', () => {
    expect(isLinkedInTab({ id: 12, url: 'https://www.linkedin.com/feed/' })).toBe(true);
    expect(isLinkedInTab({ id: 12, url: 'https://example.com/feed/' })).toBe(false);
  });

  it('validates selection sender against the active tab', () => {
    expect(isSelectionFromActiveTab({ tab: { id: 7 } }, 7)).toBe(true);
    expect(isSelectionFromActiveTab({ tab: { id: 8 } }, 7)).toBe(false);
    expect(isSelectionFromActiveTab({}, 7)).toBe(false);
  });

  it('handles selection and cancellation only for the active tab', () => {
    const listeners: Array<(message: unknown, sender: { tab?: { id?: number } }) => unknown> = [];
    const runtimeEvent = {
      addListener: vi.fn((listener) => listeners.push(listener)),
      removeListener: vi.fn((listener) => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      }),
    };
    let activeTabId: number | null = 7;
    const onSelected = vi.fn();
    const onCancelled = vi.fn();

    const cleanup = registerLinkedInSelectionListener(runtimeEvent, () => activeTabId, { onSelected, onCancelled });

    expect(listeners).toHaveLength(1);
    const listener = listeners[0]!;

    listener({ type: 'LINKEDIN_POST_SELECTED' }, { tab: { id: 8 } });
    expect(onSelected).not.toHaveBeenCalled();

    listener({ type: 'LINKEDIN_POST_SELECTED' }, { tab: { id: 7 } });
    expect(onSelected).toHaveBeenCalledOnce();

    listener({ type: 'LINKEDIN_POST_PICKER_CANCELLED' }, { tab: { id: 7 } });
    expect(onCancelled).toHaveBeenCalledOnce();

    activeTabId = null;
    listener({ type: 'LINKEDIN_POST_SELECTED' }, { tab: { id: 7 } });
    expect(onSelected).toHaveBeenCalledOnce();

    cleanup();
    expect(listeners).toHaveLength(0);
  });

  it('recognizes selection and cancellation notification types', () => {
    expect(isLinkedInPostSelectedMessage({ type: 'LINKEDIN_POST_SELECTED' })).toBe(true);
    expect(isPickerCancelledMessage({ type: 'LINKEDIN_POST_PICKER_CANCELLED' })).toBe(true);
  });
});


it('distinguishes LinkedIn branding from a supported capture page and from transport failures', () => {
  expect(isLinkedInTab({ id: 12, url: 'https://www.linkedin.com/messaging/' })).toBe(true);
  expect(canConnectLinkedIn('https://www.linkedin.com/messaging/')).toBe(false);
  expect(canConnectLinkedIn('https://linkedin.com/feed')).toBe(true);
  expect(canConnectLinkedIn('https://www.linkedin.com/posts/example')).toBe(true);
  expect(canConnectLinkedIn('https://fake.linkedin.com/feed/')).toBe(false);
  expect(linkedInConnectionFailure(new Error('Could not establish connection. Receiving end does not exist.'))).toBe('no-response');
  expect(linkedInConnectionFailure(new Error('Extension context invalidated.'))).toBe('reload');
  expect(linkedInConnectionFailure(new Error('Cannot access contents of the page'))).toBe('access');
});
