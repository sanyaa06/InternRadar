// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import { extractLinkedInPost, isConfidentLinkedInPost, resolveLinkedInPost } from './linkedin';

const confirmedFixture = `
<main>
  <section>
    <div class="unobfuscated-layout-wrapper">
      <div>
        <button aria-label="Open control menu for post by Priya Shah"></button>
        <span data-testid="expandable-text-box">Building our new team\nWe are hiring a startup intern\nApply for the summer cohort</span>
        <a href="https://www.linkedin.com/posts/priya-shah_startup-intern-activity-789">View post</a>
        <a href="https://jobs.example.org/intern">Apply here</a>
      </div>
    </div>
  </section>
</main>`;

describe('confirmed LinkedIn DOM structure', () => {
  it('reads expanded text and paragraph breaks at each capture', () => {
    const post = document.createElement('article');
    post.innerHTML = '<span data-testid="expandable-text-box"><strong>Internship</strong><button aria-expanded="false">See more</button></span>';
    expect(extractLinkedInPost(post).capture?.completeness).toBe('possibly-truncated');
    post.querySelector('span')!.innerHTML = '<h3>Internship</h3><p>First line</p><p>Apply by email.</p>';
    const draft = extractLinkedInPost(post);
    expect(draft.capture?.completeness).toBe('complete');
    expect(draft.text).toMatch(/Internship\n+First line\n+Apply by email\./);
  });
  beforeEach(() => {
    document.body.innerHTML = confirmedFixture;
  });

  it('resolves the smallest container from the text anchor', () => {
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    const post = resolveLinkedInPost(text);
    expect(post).not.toBeNull();
    expect(post?.querySelectorAll('span[data-testid="expandable-text-box"]')).toHaveLength(1);
  });

  it('extracts line breaks and author fallback from the control menu', () => {
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    const post = resolveLinkedInPost(text)!;
    const draft = extractLinkedInPost(post);

    expect(draft.text).toContain('Building our new team\nWe are hiring');
    expect(draft.authorName).toBe('Priya Shah');
    expect(draft.originalUrl).toContain('/posts/priya-shah_startup-intern-activity-789');
    expect(draft.externalLinks).toContain('https://jobs.example.org/intern');
  });

  it('rejects containers containing more than one independent post', () => {
    document.body.innerHTML = `
      <main><div id="feed"><section><span data-testid="expandable-text-box">One</span><button aria-label="Open control menu for post by One"></button></section>
      <section><span data-testid="expandable-text-box">Two</span><button aria-label="Open control menu for post by Two"></button></section></div></main>`;
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    expect(resolveLinkedInPost(text)).not.toBe(document.querySelector('#feed'));
  });

  it('allows inline attachment for a text-only confirmed individual post', () => {
    document.body.innerHTML = `
      <main><section><div><span data-testid="expandable-text-box">A startup is hiring an intern</span>
      <a href="https://www.linkedin.com/posts/example-a-startup-activity-1">Permalink</a></div></section></main>`;
    const text = document.querySelector<HTMLElement>('span[data-testid="expandable-text-box"]')!;
    const post = resolveLinkedInPost(text);
    expect(post).not.toBeNull();
    expect(post && isConfidentLinkedInPost(post)).toBe(true);
  });

  it('does not mark a container with multiple confirmed post texts as confident', () => {
    document.body.innerHTML = `
      <main><div id="feed"><span data-testid="expandable-text-box">One</span><span data-testid="expandable-text-box">Two</span></div></main>`;
    const feed = document.querySelector<HTMLElement>('#feed')!;
    expect(isConfidentLinkedInPost(feed)).toBe(false);
  });
});
