import { LINKEDIN_CAPTURE_PATHS } from '@/src/utils/picker';
import theme from '@/src/ui/denim-espresso.css?raw';
import inlineCaptureStyles from '@/src/ui/inline-capture.css?raw';
import {
  extractLinkedInPost,
  getLinkedInPostDebugCounts,
  isAdvertisement,
  isConfidentLinkedInPost,
  resolveLinkedInPost,
} from '@/src/extraction/linkedin';
import type { OpportunityDraft } from '@/src/types/opportunity';
import { normalizePostUrl } from '@/src/utils/duplicates';
import {
  isExtensionContextInvalidatedError,
  removeInternRadarDomArtifacts,
} from '@/src/utils/contentLifecycle';

interface InternRadarWindow extends Window {
  __internradarContentReady?: boolean;
  __internradarSelectedPost?: HTMLElement;
  __internradarPickerActive?: boolean;
  __internradarDebugEnabled?: boolean;
}

export default defineContentScript({
  matches: ['www.linkedin.com', 'linkedin.com'].flatMap(host =>
    LINKEDIN_CAPTURE_PATHS.flatMap(path => [`https://${host}/${path}`, `https://${host}/${path}/*`])),
  runAt: 'document_idle',
  main(ctx) {
    const state = window as InternRadarWindow;
    // WXT invalidates older instances when this script is reinjected. DOM state is
    // shared across extension generations, so remove artifacts left by a context
    // Chrome invalidated during an extension reload.
    removeInternRadarDomArtifacts();
    const captureSheet = new CSSStyleSheet();
    captureSheet.replaceSync(theme + inlineCaptureStyles);
    const tokens = captureSheet.cssRules[0] as CSSStyleRule;
    const pickerAccent = tokens.style.getPropertyValue('--primary').trim();
    document.adoptedStyleSheets.push(captureSheet);
    state.__internradarContentReady = true;
    let disposed = false;

    const devLog = (...args: unknown[]) => {
      if (import.meta.env.DEV && state.__internradarDebugEnabled) console.debug('[InternRadar]', ...args);
    };
    devLog('Content script initialized');
    const logAnchorCounts = () => devLog('DOM anchors', getLinkedInPostDebugCounts());
    logAnchorCounts();
    const notifyPicker = async (type: string) => {
      try {
        if (!disposed && ctx.isValid) await browser.runtime.sendMessage({ type });
      } catch (caught) {
        if (isExtensionContextInvalidatedError(caught)) void ctx.isInvalid;
      }
    };

    const selectPost = (post: HTMLElement) => {
      if (state.__internradarSelectedPost && state.__internradarSelectedPost !== post) {
        state.__internradarSelectedPost.style.outline = '';
        state.__internradarSelectedPost.style.outlineOffset = '';
      }
      state.__internradarSelectedPost = post;
      post.style.outline = `2px solid ${pickerAccent}`;
      post.style.outlineOffset = '3px';
      void notifyPicker('LINKEDIN_POST_SELECTED');
    };

    let hoveredPost: HTMLElement | null = null;

    ctx.addEventListener(document, 'mouseover', (event) => {
      if (!state.__internradarPickerActive) return;
      const target = event.target instanceof Element ? event.target : null;
      devLog('Hovered element', target?.tagName);
      if (!target) return;
      const post = resolveLinkedInPost(target);
      if (hoveredPost && hoveredPost !== post) {
        hoveredPost.style.outline = hoveredPost === state.__internradarSelectedPost ? `2px solid ${pickerAccent}` : '';
      }
      hoveredPost = post;
      if (post) {
        post.style.outline = `2px dashed ${pickerAccent}`;
        post.style.outlineOffset = '3px';
      }
    }, { capture: true });

    ctx.addEventListener(document, 'click', (event) => {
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
    }, { capture: true });

    ctx.addEventListener(document, 'keydown', (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !state.__internradarPickerActive) return;
      state.__internradarPickerActive = false;
      if (hoveredPost) hoveredPost.style.outline = hoveredPost === state.__internradarSelectedPost ? `2px solid ${pickerAccent}` : '';
      devLog('Picker exited with Escape');
      void notifyPicker('LINKEDIN_POST_PICKER_CANCELLED');
    }, { capture: true });

    let mutationTimer: number | undefined;
    const attachCaptureButtons = () => {
      if (disposed || ctx.isInvalid) return;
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
        button.dataset.internradarCaptureButton = 'true';
        button.type = 'button';
        button.textContent = 'Save to InternRadar';
        button.setAttribute('aria-label', 'Save this LinkedIn post to InternRadar');
        post.appendChild(button);

        ctx.addEventListener(button, 'click', async (event) => {
          event.stopPropagation();
          if (disposed || ctx.isInvalid) {
            button.textContent = 'Extension updated — refresh page';
            button.title = 'Refresh this LinkedIn page to reconnect InternRadar.';
            return;
          }
          selectPost(post);
          const draft = extractLinkedInPost(post);
          if (!draft.text.trim()) {
            button.textContent = 'Post text unavailable';
            return;
          }
          try {
            const result = await browser.runtime.sendMessage({ type: 'SAVE_OPPORTUNITY', draft }) as { duplicate?: boolean; saved?: boolean };
            button.textContent = result?.duplicate ? 'Already saved' : result?.saved
              ? draft.capture?.completeness === 'possibly-truncated' ? 'Saved · expand post to recapture' : 'Saved ✓'
              : 'Save failed';
            ctx.setTimeout(() => { if (button.isConnected) button.textContent = 'Save to InternRadar'; }, 2500);
          } catch (caught) {
            if (isExtensionContextInvalidatedError(caught) || ctx.isInvalid) {
              if (button.isConnected) {
                button.textContent = 'Extension updated — refresh page';
                button.title = 'Refresh this LinkedIn page to reconnect InternRadar.';
                button.disabled = true;
              }
              return;
            }
            if (button.isConnected) button.textContent = 'Save failed';
          }
        });
      });
    };

    attachCaptureButtons();
    const observer = new MutationObserver(() => {
      if (disposed || ctx.isInvalid) return;
      window.clearTimeout(mutationTimer);
      mutationTimer = ctx.setTimeout(attachCaptureButtons, 180);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    const onRuntimeMessage = (message: unknown) => {
      if (disposed || ctx.isInvalid) return false;
      const recapture = message as { type?: string; originalUrl?: string } | null;
      if (recapture?.type === 'RECAPTURE_LINKEDIN_POST' && typeof recapture.originalUrl === 'string') {
        const anchors = document.querySelectorAll('span[data-testid="expandable-text-box"], button[aria-label^="Open control menu for post by"]');
        const posts = new Set(Array.from(anchors, resolveLinkedInPost));
        for (const post of posts) {
          if (!post || isAdvertisement(post)) continue;
          const draft = extractLinkedInPost(post);
          if (draft.text && draft.originalUrl && normalizePostUrl(draft.originalUrl) === normalizePostUrl(recapture.originalUrl)) {
            return Promise.resolve({ draft });
          }
        }
        return Promise.resolve({ draft: null });
      }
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
          hoveredPost.style.outline = hoveredPost === state.__internradarSelectedPost ? `2px solid ${pickerAccent}` : '';
          hoveredPost.style.outlineOffset = '';
        }
        devLog('Picker cancelled');
        void notifyPicker('LINKEDIN_POST_PICKER_CANCELLED');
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
    };
    browser.runtime.onMessage.addListener(onRuntimeMessage);

    ctx.onInvalidated(() => {
      if (disposed) return;
      disposed = true;
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== captureSheet);
      observer.disconnect();
      window.clearTimeout(mutationTimer);
      try {
        browser.runtime.onMessage.removeListener(onRuntimeMessage);
      } catch {
        // Chrome may revoke runtime access before WXT emits invalidation.
      }
      state.__internradarPickerActive = false;
      if (hoveredPost) {
        hoveredPost.style.outline = '';
        hoveredPost.style.outlineOffset = '';
      }
      if (state.__internradarSelectedPost) {
        state.__internradarSelectedPost.style.outline = '';
        state.__internradarSelectedPost.style.outlineOffset = '';
      }
      state.__internradarSelectedPost = undefined;
      state.__internradarContentReady = false;
      removeInternRadarDomArtifacts();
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
