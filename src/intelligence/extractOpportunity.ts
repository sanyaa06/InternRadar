import type {
  Confidence,
  FieldEvidence,
  OpportunityDraft,
  OpportunityRole,
  StipendRange,
  StructuredFields,
} from '@/src/types/opportunity';

import { classifyLinks, refineFields } from './quality';

export const EXTRACTION_VERSION = 'phase2c-v1';

function evidence(text: string, pattern: RegExp): string[] {
  const match = text.match(pattern);
  return match?.[0] ? [match[0].replace(/\s+/g, ' ').trim().slice(0, 240)] : [];
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function field(value: unknown, confidence: Confidence, evidenceText: string[], method: string): FieldEvidence {
  return { value, confidence, evidence: evidenceText, method };
}

function cleanLineText(text: string): string {
  return text.normalize('NFKC').replace(/\u00a0/g, ' ').replace(/\r/g, '\n').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
}

export function preprocessText(text: string): string {
  return cleanLineText(text);
}

export function extractHiringCompany(text: string, draft: OpportunityDraft): FieldEvidence | undefined {
  const activeHiring = /\b(?:we(?:'|’)re hiring|we are hiring|hiring (?:an?|for)|applications? (?:are )?(?:open|accepted)|(?:internships?|intern roles?|open roles?|open positions?)\s+(?:are\s+)?(?:open|available)|open (?:internship|role|position)|roles?\s*:|apply (?:now|here|at|by)|join (?:our|the) team)/i.test(text);
  if (!activeHiring) return undefined;

  const candidates = new Map<string, string[]>();
  const add = (name: string | undefined, evidenceText: string) => {
    let clean = name?.replace(/^(?:the|a|an)\s+/i, '').replace(/[,.:;]+$/, '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 55) return;
    clean = clean.replace(/\s+(?:does|do|did|works?|operates?|provides?|offers?|builds?|makes?|enables?|helps?|uses?|has|is|was)\s*$/i, '').trim();
    if (!clean || /^(?:we|we are|our|organization|company|team|multiple|it|they|the)\b/i.test(clean)) return;
    if (/\b(?:it was|they brought|brought me|d them|with 2|queries|dropped to|milliseconds?|ms\b|standard)\b/i.test(clean)) return;
    candidates.set(clean, [...(candidates.get(clean) ?? []), evidenceText]);
  };

  for (const match of text.matchAll(/^(?:company|organization)\s*:\s*([^\n|]+)$/gim)) add(match[1], match[0]);
  for (const match of text.matchAll(/(?:hiring\s+at|join\s+(?:our\s+)?team\s+at|organization\s*[:-]|company\s*[:-])\s*([A-Za-z][A-Za-z0-9& .'-]{1,55}?)(?=\s*(?:[|,\n]|$|\b(?:for|is|at|in)\b))/gi)) {
    add(match[1], match[0].replace(/\s+/g, ' ').trim());
  }
  for (const match of text.matchAll(/([A-Z][A-Za-z0-9& .'-]{1,55}?)\s+(?:is\s+)?(?:looking\s+for|hiring|recruiting)(?:\s+for)?/g)) {
    add(match[1], match[0].replace(/\s+/g, ' ').trim());
  }
  for (const match of text.matchAll(/hiring\s+at\s+([A-Z][A-Za-z0-9& .'-]{1,55}?)(?=\s+(?:for|on|in|\.|,|$))/gi)) {
    add(match[1], match[0].replace(/\s+/g, ' ').trim());
  }

  const knownNames = /\b(Google|Rupeek|WeIntern|Microsoft|Amazon|Meta|Apple|Netflix|Adobe|IBM|Infosys|TCS|Accenture|Deloitte|Flipkart|Swiggy|Razorpay|Zomato)\b/g;
  for (const match of text.matchAll(knownNames)) {
    add(match[1], match[0]);
  }

  if (candidates.size === 1) {
    const [name, evidenceList] = candidates.entries().next().value as [string, string[]];
    return field(name, 'high', evidenceList, 'explicit-company-pattern');
  }
  if (candidates.size > 1) {
    return field(undefined, 'low', ['Multiple plausible hiring companies: ' + [...candidates.keys()].join(', ')], 'ambiguous-company-review');
  }
  if (draft.companyName?.trim()) {
    return field(draft.companyName.trim(), 'medium', ['Existing captured company metadata with active recruitment evidence'], 'captured-company-metadata');
  }
  return undefined;
}

export function isValidAdvertisedRoleTitle(title: string): boolean {
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean.length < 3 || clean.length > 90) return false;
  if (!/[A-Za-z]/.test(clean)) return false;
  if (/\b(?:it was|they brought|brought me|d them|with 2|queries|dropped to|milliseconds?|ms\b|standard)\b/i.test(clean)) return false;
  if (/^(?:it|they|he|she|we|i|our|the)\b/i.test(clean)) return false;
  if (/\b(?:at\s+\d|according to|our|their|experience|worked|joined|brought)\b/i.test(clean)) return false;
  return /\b(?:intern|internship|developer|engineer|analyst|manager|scientist|designer|architect|researcher|trainee|associate)\b/i.test(clean);
}

export function extractRoles(text: string): OpportunityRole[] {
  const rolePatterns = [
    /\b([A-Z][A-Za-z0-9+/#& -]{2,55}\b(?:Intern|Internship|Developer|Engineer|Analyst|Designer|Manager|Scientist))\b/gi,
    /(?:role\s*:?|position\s*:?|positions\s*:?|hiring\s+(?:for\s+)?)\s*([A-Za-z][A-ZaLz0-9+/#& ,.-]{2,100}?)(?=\.|\n|\b(?:location|duration|stipend|eligibility|skills|apply|deadline)\b|$)/gi,
  ];
  const titles = new Map<string, { evidence: string[]; confidence: Confidence }>();
  for (const match of text.matchAll(/(?:^|[.\n])\s*roles?\s*:\s*([^\n.]+)/gi)) {
    for (const entry of match[1]!.split(/[,;]|\s+and\s+/i)) {
      const title = entry.trim();
      if (title) titles.set(title, { evidence: [title], confidence: 'high' });
    }
  }

  for (const pattern of rolePatterns) {
    for (const match of text.matchAll(pattern)) {
      const title = (match[1] ?? '').replace(/\s+/g, ' ').replace(/[,:;]+$/, '').trim();
      if (!title || title.length > 90) continue;
      if (/^(?:role|position|position's|hiring|join)$/i.test(title)) continue;
      const current = titles.get(title) ?? { evidence: [], confidence: 'medium' as Confidence };
      current.evidence.push(match[0].replace(/\s+/g, ' ').trim().slice(0, 180));
      if (/intern|developer|engineer|analyst|scientist/i.test(title)) current.confidence = 'high';
      titles.set(title, current);
    }
  }

  return [...titles.entries()].filter(([title]) => isValidAdvertisedRoleTitle(title)).slice(0, 12).map(([title, details], index) => ({
    id: `role-${index + 1}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
    title,
    confidence: details.confidence,
    evidence: details.evidence,
  }));
}

export function extractSkills(text: string): { required: FieldEvidence[]; preferred: FieldEvidence[] } {
  const skills: Record<string, string[]> = {
    Python: ['python'], JavaScript: ['javascript', 'js'], TypeScript: ['typescript'],
    Java: ['\\bjava\\b'], 'C++': ['c\\+\\+'], 'C#': ['c#'], React: ['react'],
    'Node.js': ['node\.js', 'nodejs'], SQL: ['sql'], AWS: ['aws'], Azure: ['azure'],
    'Machine Learning': ['machine learning', 'ml'], 'Data Science': ['data science'],
    'Artificial Intelligence': ['artificial intelligence', ' ai '], TensorFlow: ['tensorflow'],
    PyTorch: ['pytorch'], Docker: ['docker'], Kubernetes: ['kubernetes'], Git: ['git'],
    'Power BI': ['power bi'], Tableau: ['tableau'], Figma: ['figma'],
  };
  const lower = ` ${text.toLowerCase()} `;
  const preferredSection = text.toLowerCase().match(/(?:preferred|good to have|nice to have)[^\n]*$/i)?.[0] ?? '';
  const required: FieldEvidence[] = [];
  const preferred: FieldEvidence[] = [];
  for (const [skill, tokens] of Object.entries(skills)) {
    for (const token of tokens) {
      const pattern = new RegExp(token, 'i');
      if (pattern.test(lower) || pattern.test(text)) {
        const evidenceList = evidence(text, pattern);
        if (preferredSection && pattern.test(preferredSection)) {
          preferred.push(field(skill, 'medium', evidenceList, 'skill-dictionary-preferred') as FieldEvidence);
        } else {
          required.push(field(skill, 'medium', evidenceList, 'skill-dictionary') as FieldEvidence);
        }
        break;
      }
    }
  }
  return { required, preferred };
}

export function extractLocationAndMode(text: string): { location?: FieldEvidence; workMode: FieldEvidence } {
  let location: string | undefined;
  const usMatch = text.match(/\b(?:US[- ]based|United States|USA|U\.S\.\b)\b/i);
  if (usMatch) location = 'United States';
  const labelMatch = text.match(/(?:location|based in|workplace|place)\s*[:\-]\s*([^\n.]{2,60}?)(?=\n|\.\||\||;|$)/i);
  const candidate = labelMatch?.[1]?.trim();
  if (candidate && !/[0-9]/.test(candidate) && !/\b(?:it|they|dropped|queries|batched|standard|brought)\b/i.test(candidate)) location = candidate;

  const locationField = location ? field(location, usMatch ? 'medium' : 'medium', [usMatch?.[0] ?? labelMatch?.[0] ?? location], 'location-context') : undefined;
  if (/\bremote\b/i.test(text)) return { location: locationField, workMode: field('Remote', 'high', evidence(text, /\bremote\b/i), 'work-mode-keyword') };
  if (/\bhybrid\b/i.test(text)) return { location: locationField, workMode: field('Hybrid', 'high', evidence(text, /\bhybrid\b/i), 'work-mode-keyword') };
  if (/\b(?:on[- ]?site|in[- ]?office|work from office)\b/i.test(text)) return { location: locationField, workMode: field('On-site', 'high', evidence(text, /\b(?:on[- ]?site|in[- ]?office|work from office)\b/i), 'work-mode-keyword') };
  return { location: locationField, workMode: field('Unknown', 'low', [], 'work-mode-unidentified') };
}

export function extractDuration(text: string): FieldEvidence | undefined {
  const match = text.match(/(?:duration|tenure)\s*[:-]?\s*([^.\n]{2,40}?)(?=\.|\n|$)/i);
  if (match?.[1]) return field(match[1].trim(), 'high', [match[0].trim()], 'duration-pattern');
  const months = text.match(/\b(\d+)\s*(?:-|–)?\s*(?:month|months)\b/i);
  if (months?.[0]) return field(months[0].trim(), 'medium', [months[0]], 'duration-keyword');
  return undefined;
}

export function extractStipend(text: string): (StipendRange & { confidence: Confidence; evidence: string[] }) | undefined {
  const match = text.match(/(?:stipend|salary|compensation)\s*[: -]?\s*(₹|INR|Rs\.?|\$|USD|€|EUR)?\s*([0-9][\d,]*)(?:\s*(?:-|–|—|to)\s*(₹|INR|Rs\.?|\$|USD|€|EUR)?\s*([0-9][\d,]*))?/i);
  if (!match) return undefined;

  const minimum = Number(match[2]!.replace(/,/g, ''));
  const maximum = match[4] ? Number(match[4].replace(/,/g, '')) : undefined;
  const rawCurrency = match[1] || match[3] || '';
  const currency = /₹|inr|rs/i.test(rawCurrency) ? 'INR' : /\$|usd/i.test(rawCurrency) ? 'USD' : /€|eur/i.test(rawCurrency) ? 'EUR' : undefined;
  const period = /per\s*month|\/month/i.test(text) ? 'month' : /per\s*year|\/year/i.test(text) ? 'year' : /per\s*hour|\/hour/i.test(text) ? 'hour' : 'stipend';
  return { minimum, maximum, currency, period, confidence: 'high', evidence: [match[0].replace(/\s+/g, ' ').trim()] };
}

export function extractDates(text: string): { startDate?: FieldEvidence; applicationDeadline?: FieldEvidence } {
  const deadlineMatch = text.match(/(?:application\s+deadline|deadline|apply\s+by|last\s+date)\s*[:-]?\s*([A-Za-z]{3,9}\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{4}-\d{1,2}-\d{1,2})/i);
  const startMatch = text.match(/(?:start\s+date|starts?|starting|joining)\s*[:-]?\s*(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|[A-Za-z]{3,9}\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{4}-\d{1,2}-\d{1,2}|immediately|immediate)\b/i);
  return {
    applicationDeadline: deadlineMatch?.[1]
      ? field(deadlineMatch[1].trim(), 'medium', [deadlineMatch[0].replace(/\s+/g, ' ').trim()], 'date-pattern')
      : undefined,
    startDate: startMatch?.[1]
      ? field(startMatch[1].trim(), 'medium', [startMatch[0].replace(/\s+/g, ' ').trim()], 'date-pattern')
      : undefined,
  };
}

export function extractEligibility(text: string): FieldEvidence[] {
  const matches = [...text.matchAll(/(?:eligibility|eligible|requirements?|qualifications?|must be|preferred)\s*[:-]?\s*([^\n.]{8,180})/gi)];
  return matches.slice(0, 8)
    .filter((match) => Boolean(match[1]))
    .map((match) => field(match[1]!.trim(), 'medium', [match[0].replace(/\s+/g, ' ').trim()], 'eligibility-pattern'));
}

export function extractApplication(draft: OpportunityDraft): { urls: FieldEvidence[]; emails: FieldEvidence[]; methods: FieldEvidence[] } {
  const text = draft.text ?? '';
  const emails = unique(text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []);
  const urls = classifyLinks(draft).filter(link => link.kind === 'application').map(link => link.url);
  const methods: FieldEvidence[] = [];
  if (emails.length) methods.push(field('Email', 'high', emails, 'application-email'));
  if (/linkedin dm|message us|direct message|dm us/i.test(text)) methods.push(field('LinkedIn DM', 'high', evidence(text, /[^\n.!?]*(?:linkedin dm|message us|direct message|dm us)[^\n.!?]*/i), 'application-keyword'));
  if (/comment\s+["“']?interested/i.test(text)) methods.push(field('Comment INTERESTED', 'high', evidence(text, /comment\s+["“']?interested["”']?/i), 'application-keyword'));
  if (urls.length) methods.push(field('Career portal', 'medium', urls, 'application-url'));
  if (/application form|google form|apply here|application link/i.test(text) && !methods.some((item) => item.value === 'Career portal')) {
    methods.push(field('Application form', 'medium', evidence(text, /application form|google form|apply here|application link/i), 'application-keyword'));
  }
  if (!methods.length) methods.push(field('Unknown', 'low', [], 'application-method-unidentified'));
  return {
    urls: urls.map((url) => field(url, 'high', [url], 'application-url')),
    emails: emails.map((email) => field(email, 'high', [email], 'application-email')),
    methods,
  };
}

export function classifyCompany(text: string, hiringCompany?: FieldEvidence): { companyType: FieldEvidence; industry: FieldEvidence[] } {
  const knownBigTech = /\b(Google|Microsoft|Amazon|Meta|Apple|Netflix|Adobe|IBM|Oracle|Salesforce)\b/i;
  const knownMnc = /\b(Infosys|TCS|Accenture|Deloitte|Cognizant|Capgemini)\b/i;
  const knownStartup = /\b(Rupeek|Razorpay|Swiggy|Zomato|Flipkart)\b/i;
  const name = typeof hiringCompany?.value === 'string' ? hiringCompany.value : '';
  const sample = name;
  let companyType: FieldEvidence;
  if (knownBigTech.test(sample)) companyType = field('Big Tech', 'high', evidence(sample, knownBigTech), 'known-company-dictionary');
  else if (knownMnc.test(sample)) companyType = field('MNC', 'high', evidence(sample, knownMnc), 'known-company-dictionary');
  else if (knownStartup.test(sample)) companyType = field('Startup', 'medium', evidence(sample, knownStartup), 'known-company-dictionary');
  else companyType = field('Unknown', 'low', [], 'company-type-unidentified');

  const industries: FieldEvidence[] = [];
  const definitions: Array<[string, RegExp]> = [
    ['AI', /\b(?:AI|artificial intelligence)\s+(?:company|startup|platform|industry)\b/i],
    ['Fintech', /\b(?:fintech|payments?|banking|lending|credit)\b/i],
    ['Healthtech', /\b(?:healthtech|healthcare|medical|pharma)\b/i],
    ['Edtech', /\b(?:edtech|education|learning platform)\b/i],
    ['SaaS', /\b(?:saas|software as a service)\b/i],
    ['E-commerce', /\b(?:e-commerce|ecommerce|marketplace|retail)\b/i],
    ['Cybersecurity', /\b(?:cybersecurity|security|infosec)\b/i],
    ['Developer tools', /\b(?:developer tools?|SDK|API platform)\b/i],
    ['Enterprise technology', /\b(?:enterprise|B2B|SaaS)\b/i],
  ];
  for (const [industry, pattern] of definitions) {
    const companyContext = text.split(/\n|(?<=[.!?])\s+/).find(line =>
      /\b(?:industry|we are an?|our company|our business|operates in|specializes in)\b/i.test(line) && pattern.test(line));
    if (companyContext) industries.push(field(industry, 'medium', [companyContext.trim()], 'industry-keyword'));
  }
  const aiHashtag = text.match(/#(?:AI|ArtificialIntelligence)\b/i)?.[0];
  const saasHashtag = text.match(/#SaaS\b/i)?.[0];
  if (aiHashtag) industries.push(field('AI', 'low', [aiHashtag], 'hashtag-weak-evidence'));
  if (saasHashtag) industries.push(field('SaaS', 'low', [saasHashtag], 'hashtag-weak-evidence'));
  return { companyType, industry: industries };
}

export function extractTechnicalDomains(text: string): FieldEvidence[] {
  const definitions: Array<[string, RegExp]> = [
    ['AI/ML', /\b(?:AI|ML|machine learning|deep learning|computer vision|LLM|LLM triage)\b/i],
    ['API optimization', /\b(?:API optimization|query batching|batched quer(?:y|ies)|rate limiting|backoff)\b/i],
    ['Database optimization', /\b(?:database|query optimization|ACID transaction|transactions?)\b/i],
    ['Information retrieval', /\b(?:search providers?|information retrieval|deduplicat(?:ion|e)|provider abstraction)\b/i],
    ['Caching', /\b(?:cach(?:e|ing)|Redis)\b/i],
    ['Background processing', /\b(?:Celery|background (?:task|worker)|workers?)\b/i],
    ['Observability', /\b(?:observability|monitoring|metrics|logging|production reliability)\b/i],
    ['Software testing', /\b(?:automated testing|test(?:s|ing)|CI\/CD)\b/i],
    ['Backend', /\b(?:backend|server-side|API development|API optimization)\b/i],
    ['Production engineering', /\b(?:production reliability|observability|ACID|Celery|Redis|rate limiting)\b/i],
    ['Concurrency', /\b(?:concurr(?:ency|ent)|batch(?:ing|ed)|worker)\b/i],
  ];
  return definitions.filter(([, pattern]) => pattern.test(text)).map(([domain, pattern]) => {
    const quotes = evidence(text, pattern);
    const hashtagOnly = quotes.length > 0 && (quotes.every(quote => /^#/.test(quote.trim())) ||
      (domain === 'AI/ML' && /#(?:AI|ArtificialIntelligence)\b/i.test(text) &&
       !/\b(?:artificial intelligence|machine learning|LLM|LLM triage)\b/i.test(text.replace(/#(?:AI|ArtificialIntelligence)\b/gi, ''))));
    return field(domain, hashtagOnly ? 'low' : 'medium', quotes,
      hashtagOnly ? 'hashtag-weak-evidence' : 'domain-keyword');
  });
}

export function extractStructuredOpportunity(draft: OpportunityDraft): StructuredFields {
  const text = preprocessText(draft.text);
  const hiringCompanyName = extractHiringCompany(text, draft);
  const roles = extractRoles(text);
  const skills = extractSkills(text);
  const locationMode = extractLocationAndMode(text);
  const dates = extractDates(text);
  const application = extractApplication({ ...draft, text });
  const classification = classifyCompany(text, hiringCompanyName);
  const domains = extractTechnicalDomains(text);
  const deadline = dates.applicationDeadline;
  const startDate = dates.startDate;
  const stipend = extractStipend(text);

  const evidenceFields = [hiringCompanyName, locationMode.location, locationMode.workMode, ...roles,
    ...skills.required, ...application.urls].filter(Boolean);
  const extractionConfidence: Confidence = evidenceFields.some((item) => item && 'confidence' in item && item.confidence === 'low')
    ? 'low'
    : evidenceFields.some((item) => item && 'confidence' in item && item.confidence === 'medium')
      ? 'medium'
      : roles.length ? 'high' : 'low';

  return refineFields({
    hiringCompanyName,
    authorEmployer: draft.companyName?.trim()
      ? field(draft.companyName.trim(), 'medium', ['Existing captured company metadata'], 'captured-company-metadata')
      : undefined,
    companyType: classification.companyType,
    industry: classification.industry,
    roleTitles: roles,
    technicalDomains: domains,
    requiredSkills: skills.required,
    preferredSkills: skills.preferred,
    eligibilityRequirements: extractEligibility(text),
    location: locationMode.location,
    workMode: locationMode.workMode,
    duration: extractDuration(text),
    startDate,
    applicationDeadline: deadline,
    stipend,
    applicationUrls: application.urls,
    applicationEmails: application.emails,
    applicationMethods: application.methods,
    extractionConfidence,
    supportingEvidence: text ? [text.slice(0, 240)] : [],
    extractionNotes: evidenceFields.length ? [] : ['No structured fields could be extracted confidently'],
  }, draft);
}
