export type CaptureSource = 'LinkedIn' | 'Wellfound' | 'Y Combinator' | 'Company careers' | 'Manual company import' | 'Manual opportunity import';
export type CaptureType = 'Opportunity' | 'Company profile' | 'Company signal' | 'Hiring signal' | 'Networking lead';
export type EmploymentType = 'Internship' | 'Full-time' | 'Part-time' | 'Contract' | 'Full-time / Internship' | 'Unknown';

export interface SourceCaptureDraft {
  url: string;
  source: CaptureSource;
  captureType: CaptureType;
  company?: string;
  role?: string;
  employmentType?: EmploymentType;
  location?: string;
  workMode?: string;
  compensation?: string;
  companyWebsite?: string;
  requirements?: string;
  description?: string;
  preferredSkills?: string;
  duration?: string;
  applicationEmail?: string;
  technicalSkills?: string;
  applicationInstructions?: string;
  notes?: string;
  evidence?: string;
  applicationUrl?: string;
  applicationSubmitted?: boolean;
  productDescription?: string;
  industry?: string;
  teamSize?: number;
  ycBatch?: string;
  founders?: string;
}

export interface SourceAdapter {
  source: CaptureSource;
  recognize(url: string): boolean;
  pageType(url: string): 'job' | 'company' | 'unknown';
  canonicalUrl(url: string): string | undefined;
  defaultCaptureType(url: string): CaptureType;
  defaultEmploymentType(url: string): EmploymentType;
  limitations: string;
}

function canonical(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return undefined;
    parsed.hash = '';
    return parsed.href;
  } catch { return undefined; }
}

function hostIs(url: string, host: string): boolean {
  const parsed = canonical(url);
  return !!parsed && new URL(parsed).hostname.replace(/^www\./, '') === host;
}

function pathOf(url: string): string {
  const parsed = canonical(url);
  return parsed ? new URL(parsed).pathname.replace(/\/$/, '') : '';
}

export const wellfoundAdapter: SourceAdapter = {
  source: 'Wellfound',
  recognize: url => hostIs(url, 'wellfound.com'),
  pageType: url => /^\/(?:company\/[^/]+\/)?jobs\/\d+(?:-[^/]+)?$/i.test(pathOf(url)) ? 'job' : 'unknown',
  canonicalUrl: canonical,
  defaultCaptureType: url => /\/jobs(?:\/|$)/i.test(url) ? 'Opportunity' : 'Company profile',
  defaultEmploymentType: () => 'Unknown',
  limitations: 'Wellfound restricts automated content collection. Enter permitted facts manually or capture the employer’s original listing on a supported job board.',
};

export function wellfoundListingKey(url: string): string | undefined {
  if (!wellfoundAdapter.recognize(url)) return undefined;
  const match = /^\/(?:company\/[^/]+\/)?jobs\/(\d+)(?:-[^/]+)?$/i.exec(pathOf(url));
  return match ? `https://wellfound.com/jobs/${match[1]}` : undefined;
}

export const ycCompanyAdapter: SourceAdapter = {
  source: 'Y Combinator',
  recognize: url => hostIs(url, 'ycombinator.com') || hostIs(url, 'workatastartup.com'),
  pageType: url => /^\/(?:companies\/[^/]+\/)?jobs\/[^/]+$/i.test(pathOf(url))
    ? 'job' : /^\/companies\/[^/]+$/i.test(pathOf(url)) ? 'company' : 'unknown',
  canonicalUrl: canonical,
  defaultCaptureType: url => /\/jobs\/|workatastartup\.com\/jobs/i.test(url) ? 'Opportunity' : 'Company profile',
  defaultEmploymentType: () => 'Unknown',
  limitations: 'YC restricts automated extraction. Enter permitted facts manually or capture the employer’s original listing on a supported job board.',
};

export const careersAdapter: SourceAdapter = {
  source: 'Company careers',
  recognize: url => /^https?:\/\//i.test(url),
  pageType: url => /\/(?:careers?|jobs?|work-with-us|join-us)(?:\/|$)/i.test(url) ? 'job' : 'unknown',
  canonicalUrl: canonical,
  defaultCaptureType: url => /\/(?:careers?|jobs?|work-with-us|join-us)(?:\/|$)/i.test(url) ? 'Opportunity' : 'Company profile',
  defaultEmploymentType: url => /\/(?:careers?|jobs?|work-with-us|join-us)(?:\/|$)/i.test(url) ? 'Unknown' : 'Unknown',
  limitations: 'User-entered URL and factual notes only. Automated careers-page extraction is not enabled by this adapter.',
};

export const sourceAdapters = [wellfoundAdapter, ycCompanyAdapter, careersAdapter] as const;

export function recognizeSource(url: string): SourceAdapter {
  const clean = url.trim();
  return sourceAdapters.find(adapter => adapter !== careersAdapter && adapter.recognize(clean))
    ?? careersAdapter;
}

export function buildManualCaptureDraft(url: string): SourceCaptureDraft {
  const adapter = recognizeSource(url);
  return {
    url: adapter.canonicalUrl(url) ?? url,
    source: adapter.source,
    captureType: adapter.pageType(url) === 'job' ? 'Opportunity' : 'Company profile',
    employmentType: adapter.defaultEmploymentType(url),
  };
}

export function radarCapture(url: string, extensionUrl?: string) {
  if (extensionUrl && /^chrome-extension:\/\//.test(extensionUrl) &&
      url.startsWith(extensionUrl.endsWith('/') ? extensionUrl : extensionUrl + '/')) {
    return { kind: 'workspace', title: 'InternRadar workspace' } as const;
  }
  const adapter = recognizeSource(url);
  const page = adapter.pageType(url);
  if (isLinkedInTab({ id: 1, url })) return { kind: 'linkedin', title: 'Capture post' } as const;
  if (adapter === wellfoundAdapter && page !== 'job') {
    return { kind: 'guide', title: 'Wellfound', hint: 'Open an individual Wellfound job listing to capture it.' } as const;
  }
  if (adapter === ycCompanyAdapter && page === 'unknown') {
    return { kind: 'guide', title: 'Y Combinator', hint: 'Open an individual YC company profile or job listing to capture it.' } as const;
  }
  if (page === 'job' && adapter !== careersAdapter) return { kind: 'job', title: 'Save opportunity' } as const;
  if (page === 'company') return { kind: 'company', title: 'Save startup' } as const;
  return { kind: 'manual', title: 'Bookmark page' } as const;
}

export function captureEvidence(draft: SourceCaptureDraft): string {
  const facts = [
    draft.evidence?.trim(),
    draft.productDescription?.trim() && `Product: ${draft.productDescription.trim()}`,
    draft.industry?.trim() && `Industry: ${draft.industry.trim()}`,
    draft.teamSize && `Team size: ${draft.teamSize}`,
    draft.ycBatch?.trim() && `YC batch: ${draft.ycBatch.trim()}`,
    draft.founders?.trim() && `Founders: ${draft.founders.trim()}`,
  ].filter(Boolean);
  return facts.join('\n') || draft.notes?.trim() ||
    `${draft.company?.trim() || 'Company'} was identified through a permitted ${draft.source} source capture.`;
}

export function classifyEmployment(roleOrText: string): EmploymentType {
  const value = roleOrText.toLocaleLowerCase().replaceAll('_', ' ');
  if (/\bfull[- ]?time\b/.test(value) && /\bintern(ship)?\b/.test(value)) return 'Full-time / Internship';
  if (/\bintern(ship)?\b|\bco[- ]?op\b|\bsummer analyst\b/.test(value)) return 'Internship';
  if (/\bfull[- ]?time\b|\bpermanent\b/.test(value)) return 'Full-time';
  if (/\bpart[- ]?time\b/.test(value)) return 'Part-time';
  if (/\bcontract(or)?\b|\bfreelance\b/.test(value)) return 'Contract';
  return 'Unknown';
}

export function isSupportedCaptureUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) && parsed.hostname.length > 0;
  } catch { return false; }
}

export interface ImportedCapturedCompany {
  companyId: string;
  name: string;
  created: boolean;
  evidence: string;
  sourceUrl: string;
}

export async function importCapturedCompany(draft: SourceCaptureDraft): Promise<ImportedCapturedCompany | undefined> {
  if (!draft.company?.trim() || !draft.url.trim()) return undefined;
  const sourceUrl = /^https?:\/\//i.test(draft.url) ? draft.url : undefined;
  if (!sourceUrl) return undefined;
  const evidence = captureEvidence(draft);
  try {
    const response = await fetch('http://127.0.0.1:8000/api/v1/discovery/companies/import', {
      method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: draft.company.trim(),
        source_url: sourceUrl,
        excerpt: evidence,
        website: draft.companyWebsite,
        location: draft.location,
        company_status: draft.captureType,
        industry: draft.industry,
        size: draft.teamSize,
        founder: draft.founders,
      }),
    });
    if (!response.ok) return undefined;
    const company = await response.json() as { id?: string; name?: string; created?: boolean };
    if (!company.id) return undefined;
    return {
      companyId: company.id,
      name: company.name ?? draft.company.trim(),
      created: company.created === true,
      evidence,
      sourceUrl,
    };
  } catch { return undefined; }
}
import { isLinkedInTab } from '../utils/picker';

