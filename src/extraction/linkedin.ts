import type { OpportunityDraft } from '@/src/types/opportunity';

const CONFIRMED_POST_TEXT_SELECTOR = 'span[data-testid="expandable-text-box"]';
const CONFIRMED_CONTROL_MENU_SELECTOR = 'button[aria-label^="Open control menu for post by"]';

const POST_SELECTOR = [
  CONFIRMED_POST_TEXT_SELECTOR,
  CONFIRMED_CONTROL_MENU_SELECTOR,
  '[data-urn^="urn:li:activity:"]',
  '[data-urn^="urn:li:ugcPost:"]',
  '[data-urn^="urn:li:share:"]',
  'article[data-urn]',
  'article[role="article"]',
  '[role="article"]',
  '[class*="feed-shared-update-v2"]',
  '[class*="update-components-actor"]',
].join(',');

const ADVERTISEMENT_SELECTOR = '[class*="ad-banner"], [class*="sponsored"], [aria-label*="Sponsored" i], [data-test-ad], [id*="ad-"]';

function cleanText(value: string | null | undefined): string | undefined {
  const text = value?.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text : undefined;
}

function firstText(container: Element, selectors: string[]): string | undefined {
  for (const selector of selectors) {
    const element = container.matches(selector)
      ? container
      : container.querySelector(selector);
    const text = cleanText(element?.textContent);
    if (text) return text;
  }
  return undefined;
}

function normalizedHref(anchor: HTMLAnchorElement | null): string | undefined {
  if (!anchor?.href) return undefined;
  try {
    const url = new URL(anchor.href);
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    url.hash = '';
    return url.toString();
  } catch {
    return undefined;
  }
}

export function getLinkedInPostDebugCounts(): { textElements: number; controlMenus: number } {
  return {
    textElements: document.querySelectorAll(CONFIRMED_POST_TEXT_SELECTOR).length,
    controlMenus: document.querySelectorAll(CONFIRMED_CONTROL_MENU_SELECTOR).length,
  };
}

export function isAdvertisement(element: Element): boolean {
  return Boolean(element.closest(ADVERTISEMENT_SELECTOR));
}

export function isConfidentLinkedInPost(post: HTMLElement): boolean {
  if (isAdvertisement(post)) return false;
  const textCount = post.querySelectorAll(CONFIRMED_POST_TEXT_SELECTOR).length;
  if (textCount !== 1) return false;

  const nestedPosts = post.querySelectorAll('[data-urn], [role="article"], article').length;
  if (nestedPosts > 1) return false;

  return Boolean(post.matches(CONFIRMED_POST_TEXT_SELECTOR) || post.querySelector(CONFIRMED_POST_TEXT_SELECTOR));
}

export function resolveLinkedInPost(target: Element): HTMLElement | null {
  if (isAdvertisement(target)) return null;

  let anchor: Element | null = target.closest(CONFIRMED_POST_TEXT_SELECTOR);
  if (!anchor) anchor = target.closest(CONFIRMED_CONTROL_MENU_SELECTOR);

  if (!anchor) {
    const semanticPost = target.closest('[data-urn], [role="article"], article');
    if (semanticPost instanceof HTMLElement) {
      const nestedPosts = semanticPost.querySelectorAll('[data-urn], [role="article"], article').length;
      if (nestedPosts === 0) {
        return semanticPost;
      }
    }
    return null;
  }

  let parent: HTMLElement | null = anchor.parentElement;
  let best: HTMLElement | null = null;
  let bestScore = -1;

  while (parent) {
    if (isAdvertisement(parent)) return null;
    if (['NAV', 'MAIN', 'BODY', 'HTML'].includes(parent.tagName)) break;

    const textCount = parent.querySelectorAll(CONFIRMED_POST_TEXT_SELECTOR).length;
    if (textCount > 1) break;

    if (textCount === 1) {
      const menuCount = parent.querySelectorAll(CONFIRMED_CONTROL_MENU_SELECTOR).length;
      const hasProfile = Boolean(parent.querySelector('a[href*="/in/"], [data-anonymize="person-name"]'));
      const hasCompany = Boolean(parent.querySelector('a[href*="/company/"]'));
      const hasUrn = Boolean(parent.querySelector('[data-urn]')) || Boolean(parent.matches('[data-urn]'));
      const nestedPosts = parent.querySelectorAll('[data-urn], [role="article"], article').length;

      if (nestedPosts <= 1) {
        const score = (menuCount ? 4 : 0) + (hasProfile ? 3 : 0) +
          (hasUrn ? 3 : 0) + (hasCompany ? 1 : 0) +
          (parent.querySelector('time[datetime], [data-test-posted-time]') ? 1 : 0);

        if (score > bestScore) {
          best = parent;
          bestScore = score;
        }
      }
    }

    parent = parent.parentElement;
  }

  return best;
}

export function findLinkedInPost(target?: Element): Element | null {
  if (target instanceof Element) {
    const resolved = resolveLinkedInPost(target);
    if (resolved) return resolved;
  }

  const textElements = Array.from(document.querySelectorAll<HTMLElement>(CONFIRMED_POST_TEXT_SELECTOR));
  if (textElements.length === 0) {
    const semanticPosts = Array.from(document.querySelectorAll<HTMLElement>('[data-urn], [role="article"], article'))
      .filter((post) => !isAdvertisement(post));
    if (semanticPosts.length === 1) return semanticPosts[0] ?? null;
    return null;
  }

  const unique = new Set<HTMLElement>();
  textElements.forEach((textElement) => {
    const post = resolveLinkedInPost(textElement);
    if (post) unique.add(post);
  });

  if (unique.size === 1) return Array.from(unique)[0] ?? null;
  return null;
}

export function extractLinkedInPost(post: Element): OpportunityDraft {
  const textElement = post.matches(CONFIRMED_POST_TEXT_SELECTOR)
    ? post
    : post.querySelector(CONFIRMED_POST_TEXT_SELECTOR);
  const readBody = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof Element) || node.matches('button, [role="button"], script, style, [data-internradar-capture-button]')) return '';
    if (node.matches('br')) return '\n';
    const children = Array.from(node.childNodes).map(readBody).join('');
    return node.matches('p, div, li, h1, h2, h3, h4') ? `\n${children}\n` : children;
  };
  const rawText = textElement ? readBody(textElement) : undefined;
  const collapsed = Array.from(post.querySelectorAll('button')).some(button =>
    /(?:see|show) more/i.test(button.getAttribute('aria-label') ?? button.textContent ?? '') &&
    (textElement?.contains(button) || button.getAttribute('aria-expanded') === 'false'));
  const text = rawText
    ? rawText.replace(/\u00a0/g, ' ').replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').trim()
    : firstText(post, [
        '[class*="feed-shared-update-v2__description"]',
        '[class*="update-components-text"]',
        '[class*="commentary"]',
        '[data-test-id="main-feed-activity-card__commentary"]',
        'span.break-words',
      ]) ?? '';

  const header = post.querySelector<HTMLElement>(
    '[class*="update-components-actor"], [class*="feed-shared-actor"], [class*="actor__container"], [class*="actor"]',
  ) ?? post;

  const authorAnchor = header.querySelector<HTMLAnchorElement>('a[href*="/in/"]') ??
    post.querySelector<HTMLAnchorElement>('a[href*="/in/"]');

  const controlMenu = post.matches(CONFIRMED_CONTROL_MENU_SELECTOR)
    ? post
    : post.querySelector(CONFIRMED_CONTROL_MENU_SELECTOR);
  const controlLabel = controlMenu?.getAttribute('aria-label') ?? '';
  const menuAuthor = /Open control menu for post by (.+)$/i.exec(controlLabel)?.[1]?.trim();

  const authorName = cleanText(authorAnchor?.querySelector('[class*="name"]')?.textContent) ??
    cleanText(authorAnchor?.querySelector('[data-anonymize="person-name"]')?.textContent) ??
    cleanText(header.querySelector('[class*="actor__name"]')?.textContent) ??
    firstText(header, [
      '[class*="update-components-actor__name"]',
      '[class*="feed-shared-actor__name"]',
      '[class*="actor__name"]',
      '[data-anonymize="person-name"]',
    ]) ?? menuAuthor;

  const authorProfileUrl = normalizedHref(authorAnchor);

  const companyAnchor = post.querySelector<HTMLAnchorElement>('a[href*="/company/"]');
  const companyName = cleanText(companyAnchor?.textContent) ??
    firstText(post, ['[class*="company-name"]', '[data-test-company-name]']);

  let originalUrl = canonicalLinkedInPostUrl(post);
  if (!originalUrl) {
    const permalinkSelectors = [
      'a[href*="/posts/"]',
      'a[href*="/feed/update/urn:li:activity:"]',
      'a[href*="?activity="]',
    ];
    for (const selector of permalinkSelectors) {
      const link = post.querySelector<HTMLAnchorElement>(selector);
      const href = normalizedHref(link);
      if (!href) continue;
      try {
        const url = new URL(href);
        const isPostsLink = url.pathname.startsWith('/posts/') && /activity-[0-9]+/i.test(url.pathname);
        const isActivityLink = url.pathname.includes('/feed/update/urn:li:activity:') ||
          /(?:urn:li:activity:|[?&]activity=)/i.test(href);
        if (isPostsLink || isActivityLink) {
          originalUrl = href;
          break;
        }
      } catch {
        // Ignore malformed permalink candidates.
      }
    }
  }

  const sourcePageUrl = getSourcePageUrl();
  const linkLabels = Object.fromEntries(Array.from(textElement?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? [])
    .flatMap(anchor => {
      const url = normalizedHref(anchor);
      const label = cleanText(anchor.textContent);
      return url && label ? [[url, label]] : [];
    }));

  const anchorLinks = Array.from(post.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .filter(anchor => !anchor.closest('[class*="comments-comment"], [class*="social-details"], [class*="reactions"]'))
    .map(normalizedHref)
    .filter((href): href is string => Boolean(href))
    .filter((href) => {
      const host = new URL(href).hostname;
      return !host.endsWith('linkedin.com') && !href.startsWith('javascript:');
    })
    .filter((href, index, all) => all.indexOf(href) === index);

  const textUrls = text.match(/https?:\/\/[^\s]+/g) ?? [];
  const externalLinks = [...anchorLinks, ...textUrls]
    .map((href) => {
      try {
        const url = new URL(href.replace(/[),.;]+$/, ''));
        return !url.hostname.endsWith('linkedin.com') ? url.toString() : undefined;
      } catch {
        return undefined;
      }
    })
    .filter((href): href is string => Boolean(href))
    .filter((href, index, all) => all.indexOf(href) === index);

  const time = post.querySelector<HTMLTimeElement>('time[datetime]');
  const publishedAt = time?.getAttribute('datetime')?.trim() ||
    cleanText(post.querySelector('[data-test-posted-time]')?.textContent);

  return {
    text,
    authorName,
    authorProfileUrl,
    companyName,
    originalUrl: originalUrl || undefined,
    sourcePageUrl,
    externalLinks: externalLinks.length ? externalLinks : undefined,
    linkLabels,
    publishedAt,
    capture: { characterCount: text.length, capturedAt: new Date().toISOString(),
      completeness: collapsed ? 'possibly-truncated' : textElement && text ? 'complete' : 'unknown' },
  };
}

function getActivityIdentifier(post: Element): string | undefined {
  const urnAttributes = [
    post.getAttribute('data-urn'),
    post.getAttribute('data-id'),
    post.getAttribute('data-activity-urn'),
  ];

  for (const element of [post, ...Array.from(post.querySelectorAll('[data-urn], [data-id], [data-activity-urn], a[href]'))]) {
    urnAttributes.push(
      element.getAttribute('data-urn'),
      element.getAttribute('data-id'),
      element.getAttribute('data-activity-urn'),
      element.getAttribute('href'),
    );
  }

  for (const value of urnAttributes.filter((item): item is string => Boolean(item))) {
    const urnMatch = /urn:li:activity:([A-Za-z0-9_-]+)/i.exec(value);
    if (urnMatch?.[1]) return urnMatch[1];

    const activityPathMatch = /activity-([0-9]+)/i.exec(value);
    if (activityPathMatch?.[1]) return activityPathMatch[1];

    const activityParamMatch = /(?:[?&]activity=|[?&]activity%3D)([^&#/?]+)/i.exec(value);
    if (activityParamMatch?.[1]) {
      const decoded = decodeURIComponent(activityParamMatch[1]);
      const identifier = /(?:urn:li:activity:)?([0-9]+)/i.exec(decoded)?.[1];
      if (identifier) return identifier;
    }
  }
  return undefined;
}

function canonicalLinkedInPostUrl(post: Element): string | undefined {
  for (const anchor of Array.from(post.querySelectorAll<HTMLAnchorElement>('a[href*="/posts/"]'))) {
    const href = normalizedHref(anchor);
    if (href) {
      try {
        const url = new URL(href);
        if (url.pathname.startsWith('/posts/') && /activity-[0-9]+/i.test(url.pathname)) return href;
      } catch {
        // Ignore malformed permalink candidates.
      }
    }
  }

  const identifier = getActivityIdentifier(post);
  if (!identifier) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(identifier)) return undefined;
  return `https://www.linkedin.com/feed/update/urn:li:activity:${identifier}/`;
}

function getSourcePageUrl(): string | undefined {
  try {
    const url = new URL(window.location.href);
    if (url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com')) {
      return url.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}
