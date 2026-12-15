import { describe, expect, it } from 'vitest';
import { contentHash, isDuplicate, normalizePostUrl } from './duplicates';

describe('duplicate detection', () => {
  it('normalizes LinkedIn tracking parameters', () => {
    expect(normalizePostUrl('https://www.linkedin.com/posts/example-123/?utm_source=share')).toBe(
      'https://linkedin.com/posts/example-123',
    );
  });

  it('detects duplicate normalized URLs', () => {
    expect(isDuplicate(
      [{ originalUrl: 'https://www.linkedin.com/posts/example-123/?trk=public_post', contentHash: 'aaa' }],
      { originalUrl: 'https://linkedin.com/posts/example-123', contentHash: 'bbb' },
    )).toBe(true);
  });

  it('detects duplicate content with normalized whitespace', () => {
    const existingHash = contentHash('We are hiring!  Join our team.');
    expect(isDuplicate(
      [{ originalUrl: 'https://linkedin.com/posts/one', contentHash: existingHash }],
      { originalUrl: 'https://linkedin.com/posts/two', contentHash: contentHash('we are hiring join our team') },
    )).toBe(true);
  });

  it('detects duplicate content when both records lack permalinks', () => {
    const hash = contentHash('We are hiring an engineering intern');
    expect(isDuplicate(
      [{ contentHash: hash }],
      { contentHash: hash },
    )).toBe(true);
  });

  it('does not compare missing URLs as duplicate URLs', () => {
    expect(isDuplicate(
      [{ contentHash: 'aaa' }],
      { contentHash: 'bbb' },
    )).toBe(false);
  });
});
