// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import { extractLinkedInPost, findLinkedInPost, resolveLinkedInPost } from './linkedin';

const feedFixture = `
<div class="scaffold-layout__main">
  <nav aria-label="Navigation"></nav>
  <div data-urn="urn:li:activity:123" class="feed-shared-update-v2">
    <div class="update-components-actor">
      <a href="https://www.linkedin.com/in/jane-doe/"><span class="update-components-actor__name">Jane Doe</span></a>
      <a href="https://www.linkedin.com/company/example-labs/"><span>Example Labs</span></a>
    </div>
    <div class="update-components-text"><span>We are hiring an engineering intern for summer 2027. Apply at https://jobs.example.com/apply</span></div>
    <time datetime="2026-12-10T10:30:00Z">December 10</time>
    <a href="https://www.linkedin.com/posts/example-labs_engineering-intern-activity-123">Permalink</a>
    <a href="https://jobs.example.com/apply">Apply</a>
  </div>
</div>`;

const searchFixture = `
<main>
  <article role="article" data-urn="urn:li:ugcPost:456">
    <div class="actor"><a href="https://www.linkedin.com/in/alex-chen/"><span class="actor__name">Alex Chen</span></a></div>
    <div class="commentary"><span>Launching our seed startup and looking for a founding engineer.</span></div>
  </article>
</main>`;

describe('LinkedIn extraction', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('extracts a feed post and explicit metadata', () => {
    document.body.innerHTML = feedFixture;
    const post = document.querySelector<HTMLElement>('[data-urn="urn:li:activity:123"]')!;
    const draft = extractLinkedInPost(post);

    expect(draft.text).toContain('engineering intern');
    expect(draft.authorName).toBe('Jane Doe');
    expect(draft.authorProfileUrl).toBe('https://www.linkedin.com/in/jane-doe/');
    expect(draft.companyName).toBe('Example Labs');
    expect(draft.originalUrl).toContain('/posts/example-labs_engineering-intern-activity-123');
    expect(draft.publishedAt).toBe('2026-12-10T10:30:00Z');
    expect(draft.externalLinks).toContain('https://jobs.example.com/apply');
  });

  it('does not use a search URL as a permalink', () => {
    window.history.replaceState({}, '', '/search/results/content/?keywords=startup');
    document.body.innerHTML = searchFixture;
    const post = document.querySelector<HTMLElement>('[role="article"]')!;
    const draft = extractLinkedInPost(post);

    expect(draft.originalUrl).toBeUndefined();
  });

  it('selects the clicked post instead of another post', () => {
    document.body.innerHTML = `
      <article role="article" data-urn="urn:li:activity:1"><span class="commentary">First post</span><a href="https://www.linkedin.com/in/one/"></a></article>
      <article role="article" data-urn="urn:li:activity:2"><span class="commentary">Second post</span><a href="https://www.linkedin.com/in/two/"></a></article>`;
    const second = document.querySelectorAll<HTMLElement>('[role="article"]')[1];
    expect(findLinkedInPost(second)).toBe(second);
  });

  it('does not infer a post when multiple visible posts exist', () => {
    document.body.innerHTML = `
      <article role="article" data-urn="urn:li:activity:1"><span class="commentary">First post</span><a href="https://www.linkedin.com/in/one/"></a></article>
      <article role="article" data-urn="urn:li:activity:2"><span class="commentary">Second post</span><a href="https://www.linkedin.com/in/two/"></a></article>`;
    expect(findLinkedInPost()).toBeNull();
  });

  it('returns a unique individual-post candidate', () => {
    document.body.innerHTML = `
      <main><article role="article" data-urn="urn:li:activity:9"><span class="commentary">Individual post</span><a href="https://www.linkedin.com/in/person/"></a></article></main>`;
    expect(findLinkedInPost()).not.toBeNull();
  });

  it('extracts author metadata from a complete post header', () => {
    document.body.innerHTML = `
      <article role="article">
        <div class="update-components-actor">
          <a href="https://www.linkedin.com/in/alex-rivera/"><span class="update-components-actor__name">Alex Rivera</span></a>
        </div>
        <button aria-label="Open control menu for post by Alex Rivera"></button>
        <span data-testid="expandable-text-box">We are hiring a summer intern</span>
      </article>`;
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    const post = resolveLinkedInPost(text)!;
    const draft = extractLinkedInPost(post);

    expect(draft.authorName).toBe('Alex Rivera');
    expect(draft.authorProfileUrl).toBe('https://www.linkedin.com/in/alex-rivera/');
  });

  it('returns no individual permalink when no valid activity identifier exists', () => {
    window.history.replaceState({}, '', '/feed/');
    document.body.innerHTML = `
      <article role="article">
        <button aria-label="Open control menu for post by Sam Lee"></button>
        <span data-testid="expandable-text-box">A startup role is open</span>
      </article>`;
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    const post = resolveLinkedInPost(text)!;
    const draft = extractLinkedInPost(post);

    expect(draft.originalUrl).toBeUndefined();
    expect(draft.sourcePageUrl).toBeUndefined();
  });

  it('returns a canonical activity permalink from an activity URN', () => {
    document.body.innerHTML = `
      <div data-urn="urn:li:activity:987654">
        <button aria-label="Open control menu for post by Sam Lee"></button>
        <span data-testid="expandable-text-box">Hiring a product intern</span>
      </div>`;
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    const post = resolveLinkedInPost(text)!;
    expect(extractLinkedInPost(post).originalUrl).toBe(
      'https://www.linkedin.com/feed/update/urn:li:activity:987654/',
    );
  });
});

const actor = (name: string, path: string) =>
  `<div class="update-components-actor"><a href="https://www.linkedin.com/${path}/"><span class="update-components-actor__name">${name}</span></a></div>`;
const body = (value: string) => `<span data-testid="expandable-text-box">${value}</span>`;

describe('LinkedIn post attribution', () => {
  it('ignores the person who liked a post and the person who commented', () => {
    document.body.innerHTML = `<article data-urn="urn:li:activity:101">
      <div class="update-components-header"><a href="https://www.linkedin.com/in/liker/">Liker</a> liked this</div>
      ${actor('Original Person', 'in/original')}${body('Original publication')}
      <div class="comments-comment-item">${actor('Commenter', 'in/commenter')}</div></article>`;
    const draft = extractLinkedInPost(document.querySelector('article')!);
    expect(draft.authorProfileUrl).toBe('https://www.linkedin.com/in/original/');
    expect(draft.authorName).toBe('Original Person');
    expect(draft.originalUrl).toContain('activity:101');
  });

  it.each(['', 'My commentary'])('attributes a repost with commentary %j to the embedded original', commentary => {
    document.body.innerHTML = `<article data-urn="urn:li:activity:102">
      ${actor('Reposter', 'in/reposter')}${commentary ? body(commentary) : ''}
      <div class="update-components-mini-update-v2" data-urn="urn:li:activity:103">
        ${actor('Original Company', 'company/original')}${body('Original publication')}
      </div></article>`;
    const post = resolveLinkedInPost(document.querySelector('.update-components-mini-update-v2 span')!)!;
    expect(post.tagName).toBe('ARTICLE');
    expect(extractLinkedInPost(post)).toMatchObject({
      authorName: 'Original Company', text: 'Original publication',
      originalUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:103/',
      linkedInAuthor: { companyUrl: 'https://www.linkedin.com/company/original/',
        originalProfileVerified: false, repostAuthors: [{ name: 'Reposter', commentary: commentary || undefined }] },
    });
  });

  it('follows a nested repost to the innermost author and keeps both repost roles', () => {
    document.body.innerHTML = `<article>
      ${actor('Outer', 'in/outer')}${body('Outer note')}
      <div class="update-components-mini-update-v2">${actor('Inner', 'in/inner')}
        <article data-urn="urn:li:activity:104">${actor('Publisher', 'in/publisher')}${body('Original text')}</article>
      </div></article>`;
    const draft = extractLinkedInPost(resolveLinkedInPost(document.querySelector('[data-urn] [data-testid]')!)!);
    expect(draft.authorProfileUrl).toContain('/in/publisher/');
    expect(draft.linkedInAuthor?.repostAuthors.map(item => item.name)).toEqual(['Outer', 'Inner']);
  });

  it('leaves the profile unavailable when only social or body links can be found', () => {
    document.body.innerHTML = `<article>
      ${actor('Reposter', 'in/reposter')}
      <div class="update-components-mini-update-v2">
        ${body('<a href="https://www.linkedin.com/in/mentioned/">Mentioned person</a> and <a href="https://www.linkedin.com/company/mentioned/">Mentioned business</a>')}
      </div></article>`;
    const draft = extractLinkedInPost(document.querySelector('article')!);
    expect(draft.authorName).toBeUndefined();
    expect(draft.authorProfileUrl).toBeUndefined();
    expect(draft.linkedInAuthor?.mentionedCompanies).toEqual(['Mentioned business']);
  });
});

it('associates the TensorTonic actor avatar with the original author and ignores the liker', () => {
  document.body.innerHTML = `<article data-urn="urn:li:activity:999">
    <div class="update-components-header"><a href="https://www.linkedin.com/in/liker/">Abinaya Thennarasu</a> likes this</div>
    <div class="update-components-actor">
      <a href="https://in.linkedin.com/in/pratham-grover/overlay/photo/?trk=feed" aria-label="View Pratham Grover’s profile"><img alt="Pratham Grover"></a>
      <span class="update-components-actor__name"><span aria-hidden="true">Pratham Grover</span><span class="visually-hidden">Pratham Grover</span></span>
      <span class="update-components-actor__description">Founder at TensorTonic</span>
    </div>${body('TensorTonic is hiring an engineer.')}</article>`;
  expect(extractLinkedInPost(document.querySelector('article')!)).toMatchObject({
    authorName: 'Pratham Grover',
    authorProfileUrl: 'https://www.linkedin.com/in/pratham-grover/',
    linkedInAuthor: { originalProfileVerified: true, employer: 'TensorTonic' },
  });
});
