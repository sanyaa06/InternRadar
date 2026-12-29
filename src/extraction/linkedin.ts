import type { OpportunityDraft } from '@/src/types/opportunity';

const CONFIRMED_POST_TEXT_SELECTOR = 'span[data-testid="expandable-text-box"]';
const CONFIRMED_CONTROL_MENU_SELECTOR = 'button[aria-label^="Open control menu for post by"]';

const POST_BOUNDARY = 'article, [role="article"], [data-urn^="urn:li:activity:"], [data-urn^="urn:li:ugcPost:"], [data-urn^="urn:li:share:"]';
const EMBEDDED_POST = '.feed-shared-update-v2__update-content, .update-components-mini-update-v2, [data-test-id="reshared-post"]';
const SOCIAL_HEADER = '.update-components-header, .feed-shared-header';
const SOCIAL_ACTIVITY = `${SOCIAL_HEADER}, [class*="comments-comment"], [class*="social-details"], [class*="reactions"]`;
const ACTOR = '.update-components-actor, .feed-shared-actor, .actor, [data-test-id="post-actor"]';

function scoped<T extends Element = HTMLElement>(post: Element, selector: string, includeSocial = false): T[] {
  return Array.from(post.querySelectorAll<T>(selector)).filter(element => {
    const nested = element.closest(POST_BOUNDARY + ', ' + EMBEDDED_POST);
    const social = element.closest(SOCIAL_ACTIVITY);
    return (!nested || nested === post || !post.contains(nested)) && (includeSocial || !social || !post.contains(social));
  });
}

function originalPost(post: Element) {
  const chain = [post];
  while (true) {
    const child = Array.from(chain.at(-1)!.querySelectorAll(EMBEDDED_POST + ', ' + POST_BOUNDARY))
      .find(candidate => {
        if (!candidate.matches(EMBEDDED_POST) && !candidate.hasAttribute('data-urn') &&
            !(candidate.querySelector(ACTOR) && candidate.querySelector(CONFIRMED_POST_TEXT_SELECTOR))) return false;
        const parent = candidate.parentElement?.closest(EMBEDDED_POST + ', ' + POST_BOUNDARY);
        return (!parent || parent === chain.at(-1) || !chain.at(-1)!.contains(parent)) &&
          (!candidate.closest(SOCIAL_ACTIVITY) || !post.contains(candidate.closest(SOCIAL_ACTIVITY)));
      });
    if (!child) return chain;
    chain.push(child);
  }
}

function author(post: Element) {
  const header = scoped(post, ACTOR)[0];
  const menu = scoped(post, CONFIRMED_CONTROL_MENU_SELECTOR)[0];
  const menuName = /Open control menu for post by (.+)$/i.exec(menu?.getAttribute('aria-label') ?? '')?.[1]?.trim();
  const nameSelector = '[class*="actor__name"], [data-anonymize="person-name"]';
  const visibleName = (element: Element | null) => {
    const text = cleanText(element?.querySelector('[aria-hidden="true"]')?.textContent ?? element?.textContent);
    const words = text?.split(' ') ?? [];
    if (words.length >= 4 && words.length % 2 === 0 && words.slice(0, words.length / 2).join(' ') === words.slice(words.length / 2).join(' '))
      return words.slice(0, words.length / 2).join(' ');
    return text;
  };
  const name = visibleName(header?.querySelector(nameSelector) ?? null) ?? menuName;
  const comparison = (value?: string) => value?.normalize('NFKC').toLocaleLowerCase();
  const linkName = (value: string | null | undefined) => cleanText(value)
    ?.replace(/^view (?:the )?/i, '').replace(/[’']s profile$/i, '');
  const anchors = header ? Array.from(header.querySelectorAll<HTMLAnchorElement>('a[href]')) : [];
  const candidates = anchors.flatMap(anchor => {
    if (anchor.closest(SOCIAL_ACTIVITY)) return [];
    const identity = linkedInIdentity(anchor);
    const labels = [visibleName(anchor.querySelector(nameSelector)), visibleName(anchor),
      linkName(anchor.getAttribute('aria-label')), linkName(anchor.querySelector('img[alt]')?.getAttribute('alt'))];
    return identity && name && labels.some(label => comparison(label) === comparison(name)) ? [{ anchor, identity }] : [];
  });
  const unique = new Set(candidates.map(candidate => candidate.identity));
  const match = unique.size === 1 ? candidates[0] : undefined;
  const url = match?.identity;
  return { name, profileUrl: url?.includes('/in/') ? url : undefined,
    companyUrl: url?.includes('/company/') ? url : undefined, header, link: match?.anchor };
}

export function normalizeLinkedInProfile(value: string) {
  const identity = linkedInIdentityUrl(value);
  return identity?.includes('/in/') ? identity : undefined;
}

function linkedInIdentity(anchor: HTMLAnchorElement) {
  const href = normalizedHref(anchor);
  return href && linkedInIdentityUrl(href);
}

function linkedInIdentityUrl(value: string) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
        !/^(.+\.)?linkedin\.com$/i.test(url.hostname) || !/^\/(in|company)\/[a-z0-9%_-]+(?:\/overlay\/[^/]+)?\/?$/i.test(url.pathname)) return undefined;
    const [, kind, slug] = url.pathname.split('/');
    return `https://www.linkedin.com/${kind}/${slug}/`;
  } catch { return undefined; }
}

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

function normalizedHref(anchor: HTMLAnchorElement | null | undefined): string | undefined {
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
  if (post.matches(POST_BOUNDARY) && scoped(originalPost(post).at(-1)!, CONFIRMED_POST_TEXT_SELECTOR).length === 1) return true;
  const textCount = post.querySelectorAll(CONFIRMED_POST_TEXT_SELECTOR).length;
  if (textCount !== 1) return false;

  const nestedPosts = post.querySelectorAll('[data-urn], [role="article"], article').length;
  if (nestedPosts > 1) return false;

  return Boolean(post.matches(CONFIRMED_POST_TEXT_SELECTOR) || post.querySelector(CONFIRMED_POST_TEXT_SELECTOR));
}

export function resolveLinkedInPost(target: Element): HTMLElement | null {
  if (isAdvertisement(target)) return null;
  if (target.closest(SOCIAL_ACTIVITY)) return null;

  const boundary = target.closest(POST_BOUNDARY);
  if (boundary instanceof HTMLElement) {
    const embed = boundary.closest(EMBEDDED_POST) ?? target.closest(EMBEDDED_POST);
    let outer = embed?.parentElement?.closest(POST_BOUNDARY);
    while (outer?.closest(EMBEDDED_POST)?.parentElement?.closest(POST_BOUNDARY)) {
      outer = outer.closest(EMBEDDED_POST)!.parentElement!.closest(POST_BOUNDARY);
    }
    return outer instanceof HTMLElement && outer.contains(target) ? outer : boundary;
  }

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

export function extractLinkedInPost(selected: Element): OpportunityDraft {
  const chain = originalPost(selected);
  const post = chain.at(-1)!;
  const repostAuthors = chain.slice(0, -1).map(wrapper => {
    const { name, profileUrl, companyUrl } = author(wrapper);
    const commentary = scoped(wrapper, CONFIRMED_POST_TEXT_SELECTOR + ', .update-components-text, .commentary')[0];
    return { name, profileUrl, companyUrl, commentary: cleanText(commentary?.textContent) };
  });
  if (chain.length === 1) {
    const header = scoped(post, SOCIAL_HEADER, true).find(node => /\breposted this\b/i.test(node.textContent ?? ''));
    const link = header && Array.from(header.querySelectorAll<HTMLAnchorElement>('a[href]'))
      .find(anchor => !!linkedInIdentity(anchor) && !!cleanText(anchor.textContent));
    const url = link && linkedInIdentity(link);
    if (header) repostAuthors.push({ name: cleanText(link?.textContent),
      profileUrl: url?.includes('/in/') ? url : undefined, companyUrl: url?.includes('/company/') ? url : undefined,
      commentary: undefined });
  }
  const bodySelector = `${CONFIRMED_POST_TEXT_SELECTOR}, .feed-shared-update-v2__description, .update-components-text, .commentary, [data-test-id="main-feed-activity-card__commentary"], span.break-words`;
  const textElement = post.matches(bodySelector) ? post :
    scoped(post, CONFIRMED_POST_TEXT_SELECTOR)[0] ?? scoped(post, bodySelector)[0];
  const readBody = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof Element) || node.matches('button, [role="button"], script, style, [data-internradar-capture-button]')) return '';
    if (node.matches('br')) return '\n';
    const children = Array.from(node.childNodes).map(readBody).join('');
    return node.matches('p, div, li, h1, h2, h3, h4') ? `\n${children}\n` : children;
  };
  const rawText = textElement ? readBody(textElement) : "";
  const collapsed = Array.from(post.querySelectorAll('button')).some(button =>
    /(?:see|show) more/i.test(button.getAttribute('aria-label') ?? button.textContent ?? '') &&
    (textElement?.contains(button) || button.getAttribute('aria-expanded') === 'false'));
  const text = rawText.replace(/\u00a0/g, ' ').replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').trim();

  const identity = author(post);
  const employer = identity.profileUrl && identity.header
    ? Array.from(identity.header.querySelectorAll<HTMLAnchorElement>('a[href]')).find(anchor => linkedInIdentity(anchor)?.includes('/company/'))
    : undefined;
  const mentions = Array.from(textElement?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? [])
    .filter(anchor => linkedInIdentity(anchor)?.includes('/company/'))
    .flatMap(anchor => cleanText(anchor.textContent) ?? []);
  const headline = identity.header && firstText(identity.header, ['[class*="actor__description"] [aria-hidden="true"]',
    '[class*="actor__description"]', '[data-anonymize="headline"]']);
  const authorEmployer = cleanText(employer?.textContent) ?? cleanText(headline?.match(/\bat\s+([^·|\n]{1,100})$/i)?.[1]);
  const companyName = identity.companyUrl ? identity.name : mentions[0] ?? authorEmployer ??
    firstText(post, ['[class*="company-name"]', '[data-test-company-name]']);

  let originalUrl = canonicalLinkedInPostUrl(post);
  if (!originalUrl) {
    const permalinkSelectors = [
      'a[href*="/posts/"]',
      'a[href*="/feed/update/urn:li:activity:"]',
      'a[href*="?activity="]',
    ];
    for (const selector of permalinkSelectors) {
      const link = scoped<HTMLAnchorElement>(post, selector)[0];
      if (link?.closest('.update-components-text, .commentary, ' + CONFIRMED_POST_TEXT_SELECTOR)) continue;
      const href = normalizedHref(link);
      if (!href || !/^(.+\.)?linkedin\.com$/i.test(new URL(href).hostname)) continue;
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
    source: 'LinkedIn',
    authorName: identity.name,
    authorProfileUrl: identity.profileUrl,
    linkedInAuthor: { companyUrl: identity.companyUrl, employer: authorEmployer, headline, mentionedCompanies: [...new Set(mentions)],
      repostAuthors, originalProfileVerified: Boolean(identity.profileUrl) },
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

  for (const element of [post, ...scoped(post, '[data-urn], [data-id], [data-activity-urn], a[href]').filter(element => !element.closest('.update-components-text, .commentary, ' + CONFIRMED_POST_TEXT_SELECTOR))]) {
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
      const decoded = activityParamMatch[1];
      const identifier = /(?:urn:li:activity:)?([0-9]+)/i.exec(decoded)?.[1];
      if (identifier) return identifier;
    }
  }
  return undefined;
}

function canonicalLinkedInPostUrl(post: Element): string | undefined {
  for (const anchor of scoped<HTMLAnchorElement>(post, 'a[href*="/posts/"]').filter(anchor => !anchor.closest('.update-components-text, .commentary, ' + CONFIRMED_POST_TEXT_SELECTOR))) {
    const href = normalizedHref(anchor);
    if (href) {
      try {
        const url = new URL(href);
        if (/^(.+\.)?linkedin\.com$/i.test(url.hostname) && url.pathname.startsWith('/posts/') && /activity-[0-9]+/i.test(url.pathname)) return href;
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
