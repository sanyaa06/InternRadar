import { extractHiringCompany } from './extractOpportunity';
import type { OpportunityDraft } from '@/src/types/opportunity';

export type LinkedInSignalCategory =
  | 'Internship announcement'
  | 'Historical internship experience'
  | 'Internship retrospective'
  | 'Candidate seeking employment'
  | 'Future hiring intention'
  | 'Technical experience'
  | 'Full-time hiring announcement'
  | 'Funding announcement'
  | 'Product launch'
  | 'Company announcement'
  | 'Engineering or technical discussion'
  | 'Founder announcement'
  | 'Startup listicle'
  | 'Expansion announcement'
  | 'Accelerator participation'
  | 'General company mention'
  | 'Unrelated post';

export interface LinkedInCompanyCandidate {
  name: string;
  role: 'Post author' | 'Subject company' | 'Author employer' | 'Mentioned company' | 'Hiring organization' | 'Product' | 'Investor' | 'Customer' | 'Publisher';
  evidence: string;
  sourceUrl?: string;
}

const COMMON_NAMES = /^(?:we|our|the|a|an|team|company|startup|organization|linkedin|google|microsoft|amazon|aws|meta|apple|github|internet)$/i;

export function classifyLinkedInSignal(text: string): LinkedInSignalCategory {
  const value = text.toLowerCase();
  const historicalInternship = /\b(?:brought me on|i (?:was|joined|worked|interned)|during (?:my|an) internship|my internship|completed (?:my |an )?internship|internship (?:at|with|was)|as (?:an |a )?intern|summer intern)\b/i.test(value);
  const candidateSeeking = /\b(?:looking for (?:an |a )?(?:internship|intern)|seeking (?:an |a )?(?:internship|intern)|open to (?:internship|intern) (?:roles?|opportunities?)?|i am (?:actively )?searching for (?:an )?internship)\b/i.test(value);
  const activeInternship = /\b(?:we(?:'|’)re hiring|we are hiring|hiring (?:an?|for)|apply (?:now|by|at)|applications? (?:are )?(?:open|accepted)|(?:internships?|intern roles?|open roles?|open positions?)\s+(?:are\s+)?(?:open|available)|open (?:internship|intern|summer) (?:role|position|opportunity)|roles?\s*:|summer internship (?:program|role|position))/i.test(value);
  const futureHiring = /\b(?:planning (?:to hire|to expand the team)|we (?:plan|hope|intend) to hire|will be hiring|looking to hire|building (?:our|the) team)\b/i.test(value);
  const activeFullTime = /\b(?:we(?:'|’)re hiring|we are hiring|open position|job opening|full[- ]?time role|recruiting (?:for|a))\b/i.test(value) && !activeInternship;
  if (candidateSeeking) return 'Candidate seeking employment';
  if (historicalInternship && !activeInternship) return 'Historical internship experience';
  if (activeInternship && /\b(?:interns?|internship|internships)\b/i.test(value)) return 'Internship announcement';
  if (futureHiring) return 'Future hiring intention';
  if (activeFullTime || activeInternship || /\b(?:is hiring|are hiring|(?:virtual|recruitment|hiring) drive)\b/i.test(value)) return 'Full-time hiring announcement';

  if (/\b(?:raised|funding|seed round|series [a-f]|pre[- ]?seed|fundraise|valuation)\b/.test(value)) return 'Funding announcement';
  if (/\b(?:launched|launching|released|rollout|beta launch|go(?:es)? live|product launch)\b/.test(value)) return 'Product launch';
  if (/\b(?:accelerator|y combinator|batch (?:of|at)|selected for|accepted into)\b/.test(value)) return 'Accelerator participation';
  if (/\b(?:expanding|expansion|opened (?:a |an )?(?:office|new office)|entered (?:the )?new market)\b/.test(value)) return 'Expansion announcement';
  if (/\b(?:top (?:startups?|companies)|listicle|startups to watch|companies to watch)\b/.test(value)) return 'Startup listicle';
  if (/\b(?:founder|co[- ]?founder|appoint(?:ed)?.*(?:cto|ceo)|joins as (?:cto|ceo)|leadership announcement)\b/.test(value)) return 'Founder announcement';
  if (/\b(?:engineering|architecture|backend|frontend|machine learning|artificial intelligence|api|system design|developer|code|prototype)\b/.test(value)) return 'Engineering or technical discussion';
  if (/\b(?:announces|announcement|proud to share|new chapter|acquires|acquisition|partners with|partnership)\b/.test(value)) return 'Company announcement';
  if (/\b(?:startup|company|corporation|business|venture|platform|product)\b/.test(value)) return 'General company mention';
  return 'Unrelated post';
}

function cleanName(value: string): string | undefined {
  let name = value.replace(/^(?:the|a|an)\s+/i, '').replace(/[,.:;]+$/, '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 80 || COMMON_NAMES.test(name)) return undefined;
  if (/\b(?:it was|they brought|brought me|d them|with 2|queries|dropped to|milliseconds?|ms\b|standard)\b/i.test(name)) return undefined;
  if (/^(?:it|they|he|she|we|i|our|the|and|from|at|with)\b/i.test(name)) return undefined;
  name = name.replace(/\s+(?:does|do|did|works?|operates?|provides?|offers?|builds?|makes?|enables?|helps?|uses?|has|is|was|creates?|launches?|announces?|raised|funding|partners?)\s*$/i, '').trim();
  if (!name || name.length > 80 || /^\S+\s+(?:does|works?|operates?)$/i.test(name)) return undefined;
  if (!/[A-Za-z]/.test(name)) return undefined;
  if (/^oasis(?:\.io|io)?$/i.test(name)) return 'Oasis.io';
  return name;
}

export function extractLinkedInCompanyCandidates(draft: OpportunityDraft): LinkedInCompanyCandidate[] {
  const text = draft.text ?? '';
  const candidates = new Map<string, LinkedInCompanyCandidate>();
  const supportedNames = new Set<string>();
  const addSupported = (name: string | undefined) => {
    const clean = cleanName(name ?? '');
    if (clean) supportedNames.add(clean.toLocaleLowerCase());
  };
  addSupported(draft.companyName);

  const aliasKey = (name: string) => name.normalize('NFKC').toLocaleLowerCase()
    .replace(/^www\./, '').replace(/\b(?:inc|llc|ltd|pvt|private|company|corp)\b/g, '')
    .replace(/[^a-z0-9]+/g, '').trim();

  const add = (name: string | undefined, role: LinkedInCompanyCandidate['role'], evidence: string, sourceUrl?: string) => {
    const clean = cleanName(name ?? '');
    if (!clean) return;
    const key = aliasKey(clean);
    if (!key) return;

    const supportedMatch = [...supportedNames].find(supported => {
      const supportedKey = aliasKey(supported);
      return supportedKey && (key === supportedKey || key.startsWith(supportedKey) || supportedKey.startsWith(key));
    });
    if (supportedMatch) {
      const supportedName = [...supportedNames].map(value => value).find(value => aliasKey(value) === supportedMatch);
      const canonical = draft.companyName && aliasKey(draft.companyName) === supportedMatch
        ? cleanName(draft.companyName)!
        : supportedName ? supportedName.replace(/^./, first => first.toUpperCase()) : clean;
      const resolved = cleanName(canonical);
      if (resolved) {
        const existing = [...candidates.entries()].find(([, item]) => aliasKey(item.name) === supportedMatch);
        if (existing) return;
        candidates.set(aliasKey(resolved), { name: resolved, role, evidence: evidence.trim().slice(0, 240), sourceUrl });
      }
      return;
    }

    const existing = [...candidates.entries()].find(([, item]) => aliasKey(item.name) === key);
    if (!existing) candidates.set(key, { name: clean, role, evidence: evidence.trim().slice(0, 240), sourceUrl });
  };

  const hiring = extractHiringCompany(text, draft);
  if (hiring?.method === 'explicit-hiring-subject' && typeof hiring.value === 'string') {
    return [{ name: hiring.value, role: 'Hiring organization', evidence: hiring.evidence[0] ?? '', sourceUrl: draft.originalUrl }];
  }
  if (draft.companyName) {
    const clean = cleanName(draft.companyName);
    if (clean) {
      const sentence = text.split(/\n|(?<=[.!?])\s+/).find(line => line.toLocaleLowerCase().includes(clean.toLocaleLowerCase()));
      add(clean, 'Subject company', sentence?.trim() || `Captured company metadata: ${clean}`, draft.sourcePageUrl);
    }
  }

  for (const match of text.matchAll(/(?:company|organization|startup)\s*[:\-]\s*([A-Z][A-Za-z0-9& .'-]{1,55}?)(?=\s*(?:\||,|\n|$))/gim)) {
    add(match[1], 'Mentioned company', match[0], draft.originalUrl);
  }
  for (const match of text.matchAll(/\b([A-Z][A-Za-z0-9& .'-]{1,55}?)\s+(?:raised|funding|secured|launched|announced|released|is expanding|partners with)\b/g)) {
    add(match[1], 'Mentioned company', match[0], draft.originalUrl);
  }
  for (const match of text.matchAll(/(?:founded|co-founded|launched|joined)\s+([A-Z][A-Za-z0-9& .'-]{1,55}?)(?=\s*(?:[,.!]|\b(?:as|to|for|with|and|from)\b|$))/g)) {
    add(match[1], 'Mentioned company', match[0], draft.originalUrl);
  }

  for (const url of draft.externalLinks ?? []) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, '').replace(/^[A-Z]/, letter => letter.toLowerCase());
      const label = host.split('.')[0] ?? '';
      if (label && !COMMON_NAMES.test(label) && label.length >= 3) {
        const name = label.replace(/[-_]/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
        add(name, 'Mentioned company', `Public link: ${url}`, url);
      }
    } catch { /* ignore invalid external URLs */ }
  }

  return [...candidates.values()].slice(0, 8);
}

export interface ImportedLinkedInCompany {
  companyId: string;
  name: string;
  created: boolean;
  evidence: string;
  category: LinkedInSignalCategory;
  sourceUrl: string;
}

export async function importLinkedInCompanies(draft: OpportunityDraft, candidates: LinkedInCompanyCandidate[], category: LinkedInSignalCategory): Promise<ImportedLinkedInCompany[]> {
  const imported: ImportedLinkedInCompany[] = [];

  for (const candidate of candidates) {
    const sourceUrl = draft.originalUrl || candidate.sourceUrl || draft.sourcePageUrl;
    if (!sourceUrl) continue;
    const excerpt = candidate.evidence.length >= 10
      ? candidate.evidence
      : `${candidate.name} was mentioned in a captured LinkedIn post.`;

    const normalizedName = candidate.name.normalize('NFKC').toLocaleLowerCase().replace(/[^a-z0-9]+/g, '');
    const website = (draft.externalLinks ?? []).map(url => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
        const hostName = parsed.hostname.replace(/^www\./, '').split('.')[0] ?? '';
        const normalizedHost = hostName.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '');
        return normalizedHost === normalizedName
          ? parsed.href : undefined;
      } catch { return undefined; }
    }).find(Boolean);

    try {
      const response = await fetch('http://127.0.0.1:8000/api/v1/discovery/companies/import', {
        method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: candidate.name,
          source_url: sourceUrl,
          excerpt: candidate.role === 'Hiring organization' ? draft.text.slice(0, 4000) : excerpt,
          captured_author: draft.authorName && (candidate.role === 'Hiring organization' || draft.linkedInAuthor?.employer?.toLowerCase() === candidate.name.toLowerCase()) && draft.originalUrl
            ? { name: draft.authorName, headline: draft.linkedInAuthor?.headline,
              profile: draft.linkedInAuthor?.originalProfileVerified ? draft.authorProfileUrl : undefined,
              employer: draft.linkedInAuthor?.employer } : undefined,
          published: draft.publishedAt?.slice(0, 10),
          company_status: category,
          website,
        }),
      });
      if (response.ok) {
        const company = await response.json() as { id?: string; name?: string; created?: boolean };
        if (company.id) imported.push({
          companyId: company.id,
          name: company.name ?? candidate.name,
          created: company.created === true,
          evidence: excerpt,
          category,
          sourceUrl,
        });
      }
    } catch { /* The company library may be offline. */ }
  }
  return imported;
}
