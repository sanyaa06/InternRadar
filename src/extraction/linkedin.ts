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

export function resolveLinkedInPost(target: Element): HTMLElement | null {
  if (isAdvertisement(target)) return null;

  let anchor: Element | null = target.closest(CONFIRMED_POST_TEXT_SELECTOR);
  if (!anchor) anchor = target.closest(CONFIRMED_CONTROL_MENU_SELECTOR);
  if (!anchor) {
    const semanticPost = target.closest('[data-urn], [role="article"], article');
    if (semanticPost instanceof HTMLElement) {
      const nestedPosts = semanticPost.querySelectorAll('[data-urn], [role="article"], article').length;
      if (nestedPosts === 0) return semanticPost;
    }
  }
  if (!anchor) return null;

  let parent: HTMLElement | null = anchor instanceof HTMLElement ? anchor : anchor.parentElement;
  while (parent) {
    if (isAdvertisement(parent)) return null;
    if (['NAV', 'MAIN', 'BODY', 'HTML'].includes(parent.tagName)) break;

    const textCount = parent.querySelectorAll(CONFIRMED_POST_TEXT_SELECTOR).length;
    const menuCount = parent.querySelectorAll(CONFIRMED_CONTROL_MENU_SELECTOR).length;
    const isActivity = Boolean(parent.matches('[data-urn^="urn:li:activity:"], [data-urn^="urn:li:ugcPost:"], [data-urn^="urn:li:share:"], [role="article"]'));

    if (textCount === 1 && (menuCount === 1 || isActivity)) {
      return parent;
    }
    parent = parent.parentElement;
  }
  return null;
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

export function extractLinkedInPost(post: Element): OpportunityDraft & { originalUrl: string } {
  const textElement = post.matches(CONFIRMED_POST_TEXT_SELECTOR)
    ? post
    : post.querySelector(CONFIRMED_POST_TEXT_SELECTOR);
  const rawText = textElement instanceof HTMLElement
    ? textElement.innerText?.trim() ? textElement.innerText : textElement.textContent
    : textElement?.textContent;
  const text = rawText
    ? rawText.replace(/\u00a0/g, ' ').replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').trim()
    : firstText(post, [
        '[class*="feed-shared-update-v2__description"]',
        '[class*="update-components-text"]',
        '[class*="commentary"]',
        '[data-test-id="main-feed-activity-card__commentary"]',
        'span.break-words',
      ]) ?? '';

  const authorAnchor = post.querySelector<HTMLAnchorElement>('a[href*="/in/"][href*="linkedin.com"]') ??
    post.querySelector<HTMLAnchorElement>('a[href*="/in/"]');

  const controlMenu = post.matches(CONFIRMED_CONTROL_MENU_SELECTOR)
    ? post
    : post.querySelector(CONFIRMED_CONTROL_MENU_SELECTOR);
  const controlLabel = controlMenu?.getAttribute('aria-label') ?? '';
  const menuAuthor = /Open control menu for post by (.+)$/i.exec(controlLabel)?.[1]?.trim();

  const authorName = cleanText(authorAnchor?.querySelector('[class*="name"]')?.textContent) ??
    menuAuthor ??
    firstText(post, [
      '[class*="update-components-actor__name"]',
      '[class*="feed-shared-actor__name"]',
      '[class*="actor__name"]',
      '[data-anonymize="person-name"]',
    ]);

  const authorProfileUrl = normalizedHref(authorAnchor);

  const companyAnchor = post.querySelector<HTMLAnchorElement>('a[href*="/company/"]');
  const companyName = cleanText(companyAnchor?.textContent) ??
    firstText(post, ['[class*="company-name"]', '[data-test-company-name]']);

  let originalUrl = '';
  const permalinkSelectors = [
    'a[href*="/posts/"]',
    'a[href*="/feed/update/"]',
    'a[href*="?activity="]',
  ];
  for (const selector of permalinkSelectors) {
    const link = post.querySelector<HTMLAnchorElement>(selector);
    const href = normalizedHref(link);
    if (href && !href.includes('/search/results/') && !href.includes('/feed/?')) {
      originalUrl = href;
      break;
    }
  }

  const anchorLinks = Array.from(post.querySelectorAll<HTMLAnchorElement>('a[href]'))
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
    originalUrl,
    externalLinks: externalLinks.length ? externalLinks : undefined,
    publishedAt,
  };
}
