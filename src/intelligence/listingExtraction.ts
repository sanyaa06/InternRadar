import { extractStructuredOpportunity } from './extractOpportunity';
import { buildManualCaptureDraft, classifyEmployment, isSupportedCaptureUrl, recognizeSource, type SourceCaptureDraft } from './sourceCapture';

export function greenhouseListing(url: string) {
  if (recognizeSource(url).source !== 'Company careers') return undefined;
  try {
    const page = new URL(url);
    if (page.protocol !== 'https:' || page.port || page.username || page.password ||
        !['boards.greenhouse.io', 'job-boards.greenhouse.io'].includes(page.hostname)) return undefined;
    const match = /^\/([\w-]+)\/jobs\/(\d+)\/?$/.exec(page.pathname);
    if (!match) return undefined;
    const [, board, id] = match;
    return {
      id,
      url: `https://job-boards.greenhouse.io/${board}/jobs/${id}`,
      api: `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}?pay_transparency=true`,
    };
  } catch { return undefined; }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function field(value: unknown, limit = 1000) {
  return typeof value === 'string' ? value.trim().slice(0, limit) || undefined : undefined;
}

function listingText(value: unknown) {
  const html = field(value, 100000);
  if (!html) return undefined;
  // Decode in an inert template, then discard markup before rendering or saving.
  const template = document.createElement('template');
  template.innerHTML = html;
  const decoded = template.content.textContent ?? '';
  if (!template.content.querySelector('*') && /<\/?[a-z][^>]*>/i.test(decoded)) template.innerHTML = decoded;
  template.content.querySelectorAll('script,style,noscript').forEach(node => node.remove());
  template.content.querySelectorAll('p,li,br,h1,h2,h3,h4,div').forEach(node => node.after('\n'));
  return field(template.content.textContent, 12000);
}

export function parseGreenhouseListing(url: string, payload: unknown): SourceCaptureDraft {
  const listing = greenhouseListing(url);
  const data = object(payload);
  if (!listing || String(data.id) !== listing.id) throw new Error('The response did not match this listing.');
  const role = field(data.title);
  if (!role) throw new Error('This listing did not contain a job title.');
  const description = listingText(data.content);
  const metadata = new Map((Array.isArray(data.metadata) ? data.metadata : []).map(entry => {
    const item = object(entry);
    return [field(item.name)?.toLowerCase(), Array.isArray(item.value) ? item.value.filter(v => typeof v === 'string').join(' / ') : item.value];
  }));
  const employment = field(metadata.get('employment type'));
  const employmentLine = description?.match(/^\s*(?:employment type|job type)\s*:\s*([^\n]+)/im)?.[1];
  const location = field(object(data.location).name);
  const structured = extractStructuredOpportunity({ text: description ?? '' });
  const skills = (items: typeof structured.requiredSkills) => items.map(item => String(item.value)).join(', ') || undefined;
  const pay = (Array.isArray(data.pay_input_ranges) ? data.pay_input_ranges : []).flatMap(value => {
    const range = object(value);
    if (typeof range.min_cents !== 'number' || typeof range.max_cents !== 'number') return [];
    return [`${field(range.currency_type) ?? ''} ${range.min_cents / 100}–${range.max_cents / 100}`.trim()];
  }).join('; ');
  const website = field(metadata.get('company website'));
  const size = metadata.get('company size');
  return {
    ...buildManualCaptureDraft(listing.url),
    captureType: 'Opportunity',
    company: field(data.company_name, 120),
    role,
    description,
    employmentType: classifyEmployment(employment ?? employmentLine ?? role),
    location,
    workMode: field(metadata.get('work mode')) ?? (location && /^(remote|hybrid|on[- ]?site)$/i.test(location) ? location : undefined),
    compensation: pay || field(metadata.get('compensation')),
    requirements: field(metadata.get('experience requirements')) ?? (structured.eligibilityRequirements.map(item => item.evidence.join(' ')).join('\n') || undefined),
    technicalSkills: field(metadata.get('required skills')) ?? skills(structured.requiredSkills),
    preferredSkills: field(metadata.get('preferred skills')) ?? skills(structured.preferredSkills),
    companyWebsite: website && isSupportedCaptureUrl(website) ? website : undefined,
    teamSize: typeof size === 'number' && Number.isInteger(size) && size > 0 ? size : undefined,
    ycBatch: field(metadata.get('yc batch')),
    applicationInstructions: field(metadata.get('application instructions')) ?? `Apply through the original listing: ${listing.url}`,
  };
}

export async function extractListing(url: string, signal: AbortSignal): Promise<SourceCaptureDraft> {
  const listing = greenhouseListing(url);
  if (!listing) throw new Error('Automatic extraction is unavailable for this source.');
  const response = await fetch(listing.api, { signal, redirect: 'error', credentials: 'omit' });
  if (!response.ok) throw new Error('The listing could not be retrieved. You can still capture it manually.');
  return parseGreenhouseListing(url, await response.json());
}
