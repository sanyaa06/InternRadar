export function normalizePostUrl(input: string): string {
  try {
    const url = new URL(input);
    url.hash = '';
    url.search = '';
    url.hostname = url.hostname.replace(/^www\./, '');
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    return input.trim().replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase();
  }
}

export function normalizeContent(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function contentHash(text: string): string {
  const normalized = normalizeContent(text);
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function isDuplicate(
  existing: readonly { originalUrl: string; contentHash: string }[],
  candidate: { originalUrl: string; contentHash: string },
): boolean {
  const url = normalizePostUrl(candidate.originalUrl);
  return existing.some((item) =>
    normalizePostUrl(item.originalUrl) === url || item.contentHash === candidate.contentHash,
  );
}
