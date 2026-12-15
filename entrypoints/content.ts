import {
  extractLinkedInPost,
  getLinkedInPostDebugCounts,
  isAdvertisement,
  isConfidentLinkedInPost,
  resolveLinkedInPost,
} from '@/src/extraction/linkedin';
import type { OpportunityDraft } from '@/src/types/opportunity';

interface InternRadarWindow extends Window {
  __internradarContentReady?: boolean;
  __internradarSelectedPost?: HTMLElement;
  __internradarPickerActive?: boolean;
  __internradarDebugEnabled?: boolean;
}

export default defineContentScript({
  matches: [
    'https://www.linkedin.com/feed/*',
    'https://www.linkedin.com/search/*',
    'https://www.linkedin.com/posts/*',
    'https://www.linkedin.com/in/*',
    'https://www.linkedin.com/jobs/*',
  ],
  runAt: 'document_idle',
  main() {
    const state = window as InternRadarWindow;
    if (state.__internradarContentReady) return;
    state.__internradarContentReady = true;

    const devLog = (...args: unknown[]) => {
      if (import.meta.env.DEV && state.__internradarDebugEnabled) console.debug('[InternRadar]', ...args);
    };
    devLog('Content script initialized');
    const logAnchorCounts = () => devLog('DOM anchors', getLinkedInPostDebugCounts());
    logAnchorCounts();

    const selectPost = (post: HTMLElement) => {
      if (state.__internradarSelectedPost && state.__internradarSelectedPost !== post) {
        state.__internradarSelectedPost.style.outline = '';
        state.__internradarSelectedPost.style.outlineOffset = '';
      }
      state.__internradarSelectedPost = post;
      post.style.outline = '2px solid #b9d96b';
      post.style.outlineOffset = '3px';
      void browser.runtime.sendMessage({ type: 'LINKEDIN_POST_SELECTED' })
        .then(() => devLog('Selection notification delivered'))
        .catch(() => devLog('Selection notification delivery failed'));
    };

    let hoveredPost: HTMLElement | null = null;

    document.addEventListener('mouseover', (event) => {
      if (!state.__internradarPickerActive) return;
      const target = event.target instanceof Element ? event.target : null;
      devLog('Hovered element', target?.tagName);
      if (!target) return;
      const post = resolveLinkedInPost(target);
      if (hoveredPost && hoveredPost !== post) {
        hoveredPost.style.outline = hoveredPost === state.__internradarSelectedPost ? '2px solid #b9d96b' : '';
      }
      hoveredPost = post;
      if (post) {
        post.style.outline = '2px dashed #b9d96b';
        post.style.outlineOffset = '3px';
      }
    }, true);

    document.addEventListener('click', (event) => {
      if (!state.__internradarPickerActive) return;
      const target = event.target instanceof Element ? event.target : null;
      devLog('Clicked element', target?.tagName);
      if (!target) return;
      const post = resolveLinkedInPost(target);
      devLog('Resolved post container', post?.tagName, post?.getAttribute('data-urn'));
      if (!post) {
        devLog('Selection failure', 'VALID_POST_NOT_FOUND');
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      selectPost(post);
      state.__internradarPickerActive = false;
      if (hoveredPost && hoveredPost !== post) hoveredPost.style.outline = '';
      devLog('Picker exited after selection');

      const draft = extractLinkedInPost(post);
      devLog(draft.text ? 'Extraction result ready' : 'Extraction failure: missing text', draft.originalUrl ? 'permalink present' : 'permalink missing');
    }, true);

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.__internradarPickerActive) return;
      state.__internradarPickerActive = false;
      if (hoveredPost) hoveredPost.style.outline = hoveredPost === state.__internradarSelectedPost ? '2px solid #b9d96b' : '';
      devLog('Picker exited with Escape');
      void browser.runtime.sendMessage({ type: 'LINKEDIN_POST_PICKER_CANCELLED' });
    }, true);

    let mutationTimer: number | undefined;
    const attachCaptureButtons = () => {
      const posts = new Set<HTMLElement>();
      document.querySelectorAll<HTMLElement>('span[data-testid="expandable-text-box"] , button[aria-label^="Open control menu for post by"]')
        .forEach((anchor) => {
          const post = resolveLinkedInPost(anchor);
          if (post) posts.add(post);
        });
      logAnchorCounts();
      posts.forEach((post) => {
        if (isAdvertisement(post) || !isConfidentLinkedInPost(post)) return;
        if (post.dataset.internradarCaptureAttached === 'true') return;

        post.dataset.internradarCaptureAttached = 'true';

        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Save to InternRadar';
        button.setAttribute('aria-label', 'Save this LinkedIn post to InternRadar');
        Object.assign(button.style, {
          margin: '8px 12px 10px',
          border: '1px solid #b9d96b',
          borderRadius: '999px',
          background: '#111411',
          color: '#b9d96b',
          padding: '6px 10px',
          fontSize: '12px',
          fontWeight: '700',
          cursor: 'pointer',
        });
        post.appendChild(button);

        button.addEventListener('click', async (event) => {
          event.stopPropagation();
          selectPost(post);
          const draft = extractLinkedInPost(post);
          if (!draft.text.trim()) {
            button.textContent = 'Post text unavailable';
            return;
          }
          try {
            const result = await browser.runtime.sendMessage({ type: 'SAVE_OPPORTUNITY', draft }) as { duplicate?: boolean; saved?: boolean };
            button.textContent = result?.duplicate ? 'Already saved' : result?.saved ? 'Saved ✓' : 'Save failed';
            window.setTimeout(() => { button.textContent = 'Save to InternRadar'; }, 2500);
          } catch {
            button.textContent = 'Save failed';
          }
        });
      });
    };

    attachCaptureButtons();
    new MutationObserver(() => {
      window.clearTimeout(mutationTimer);
      mutationTimer = window.setTimeout(attachCaptureButtons, 180);
    }).observe(document.body, { childList: true, subtree: true });

    browser.runtime.onMessage.addListener((message: unknown) => {
      if (isPingMessage(message)) return Promise.resolve({ ok: true, ready: true });

      if (isSetDebugMessage(message)) {
        state.__internradarDebugEnabled = message.enabled;
        devLog(message.enabled ? 'Debug mode enabled' : 'Debug mode disabled');
        return Promise.resolve({ ok: true });
      }

      if (isActivatePickerMessage(message)) {
        state.__internradarPickerActive = true;
        devLog('Picker activated');
        logAnchorCounts();
        return Promise.resolve({ ok: true, ready: true });
      }

      if (isCancelPickerMessage(message)) {
        state.__internradarPickerActive = false;
        if (hoveredPost) {
          hoveredPost.style.outline = hoveredPost === state.__internradarSelectedPost ? '2px solid #b9d96b' : '';
          hoveredPost.style.outlineOffset = '';
        }
        devLog('Picker cancelled');
        void browser.runtime.sendMessage({ type: 'LINKEDIN_POST_PICKER_CANCELLED' });
        return Promise.resolve({ ok: true });
      }

      if (isPreviewMessage(message)) {
        const post = state.__internradarSelectedPost;
        if (!post) {
          devLog('Preview result', 'NO_SELECTION');
          return Promise.resolve({ ok: false, reasonCode: 'NO_SELECTION', draft: null, reason: 'Select a LinkedIn post before capturing.' });
        }
        const draft = extractLinkedInPost(post);
        if (!draft.text.trim()) {
          devLog('Preview result', 'EXTRACTION_FAILED');
          return Promise.resolve({ ok: false, reasonCode: 'EXTRACTION_FAILED', draft: null, reason: 'The selected post text could not be extracted.' });
        }
        devLog('Preview result', 'READY');
        return Promise.resolve({ ok: true, reasonCode: 'READY', draft, reason: undefined });
      }

      if (!isExtractMessage(message)) return false;
      const post = state.__internradarSelectedPost;
      if (!post) {
        devLog('Capture result', 'NO_SELECTION');
        return Promise.resolve({ ok: false, reasonCode: 'NO_SELECTION', draft: null, reason: 'Select a LinkedIn post first, then click Capture current post.' });
      }
      if (!post.isConnected) {
        devLog('Capture result', 'SELECTION_STALE');
        return Promise.resolve({ ok: false, reasonCode: 'SELECTION_STALE', draft: null, reason: 'The selected post is no longer visible. Select it again.' });
      }
      const draft = extractLinkedInPost(post);
      if (!draft.text.trim()) {
        devLog('Capture result', 'EXTRACTION_FAILED');
        return Promise.resolve({ ok: false, reasonCode: 'EXTRACTION_FAILED', draft: null, reason: 'The selected post text could not be extracted.' });
      }
      devLog('Capture result', 'READY');
      return Promise.resolve({ ok: true, reasonCode: 'READY', draft, reason: undefined });
    });
  },
});

function isPingMessage(message: unknown): message is { type: 'PING_LINKEDIN_CONTENT' } {
  return !!message && typeof message === 'object' && (message as { type?: unknown }).type === 'PING_LINKEDIN_CONTENT';
}

function isSetDebugMessage(message: unknown): message is { type: 'SET_POST_PICKER_DEBUG'; enabled: boolean } {
  return !!message && typeof message === 'object' &&
    (message as { type?: unknown }).type === 'SET_POST_PICKER_DEBUG' &&
    typeof (message as { enabled?: unknown }).enabled === 'boolean';
}

function isActivatePickerMessage(message: unknown): message is { type: 'ACTIVATE_POST_PICKER' } {
  return !!message && typeof message === 'object' && (message as { type?: unknown }).type === 'ACTIVATE_POST_PICKER';
}

function isCancelPickerMessage(message: unknown): message is { type: 'CANCEL_POST_PICKER' } {
  return !!message && typeof message === 'object' && (message as { type?: unknown }).type === 'CANCEL_POST_PICKER';
}

function isPreviewMessage(message: unknown): message is { type: 'GET_SELECTED_POST_PREVIEW' } {
  return !!message && typeof message === 'object' && (message as { type?: unknown }).type === 'GET_SELECTED_POST_PREVIEW';
}

function isExtractMessage(message: unknown): message is { type: 'EXTRACT_LINKEDIN_POST' } {
  return !!message && typeof message === 'object' && (message as { type?: unknown }).type === 'EXTRACT_LINKEDIN_POST';
}
