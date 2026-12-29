import type { FieldEvidence, OpportunityDraft, StipendRange, StructuredFields } from '../types/opportunity';

export function publicUrl(value: string): string | undefined {
  if (!/^https?:\/\/[^\s/]/i.test(value) || /\s/.test(value)) return;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(url.hostname)) return;
    return url.href;
  } catch { return undefined; }
}

export function classifyLinks(draft: OpportunityDraft) {
  const text = draft.text;
  const matches = [...text.matchAll(/https?:\/\/[^\s<>"\])]+/gi)];
  const links = new Map<string, NonNullable<StructuredFields['classifiedLinks']>[number]>();
  for (const candidate of [...(draft.externalLinks ?? []), ...matches.map(m => m[0].replace(/[.,;]+$/, ''))]) {
    const url = publicUrl(candidate);
    if (!url) continue;
    const parsed = new URL(url);
    const context = matches.flatMap(m => publicUrl(m[0].replace(/[.,;]+$/, '')) === url
      ? [text.slice(Math.max(0, m.index! - 90), m.index).split(/\n\s*\n/).at(-1)!.trim()]
      : []).join('\n');
    const label = draft.linkLabels?.[candidate] ?? '';
    const application = /(?:apply(?:\s+here|\s+at|\s+via|\s+using)?|submit your application|application (?:form|link))\s*[:→-]?\s*$/i.test(context) ||
      (/apply|submit your application|application (?:form|link)/i.test(label) && text.includes(label)) ||
      /^(?:forms\.gle|(?:boards|job-boards)\.greenhouse\.io|jobs\.lever\.co)$/.test(parsed.hostname) ||
      (parsed.hostname === 'docs.google.com' && parsed.pathname.startsWith('/forms/'));
    const kind = /^(?:react\.js|vue\.js|node\.js|react\.dev|vuejs\.org|nodejs\.org|github\.com)$/.test(parsed.hostname)
      ? 'technology' : /(?:^|\.)linkedin\.com$/.test(parsed.hostname) && /^\/(?:in|company)\//.test(parsed.pathname)
      ? 'social' : application ? 'application' : /(?:company website|official website)\s*:?\s*$/i.test(context)
      ? 'company' : context ? 'other' : 'unknown';
    links.set(url, { url, kind, evidence: label && text.includes(label) ? [label] : context ? [candidate] : [] });
  }
  return [...links.values()];
}

const skillPattern = /\b(?:React(?:\.js)?|Vue(?:\.js)?|Angular(?:\.js)?|Node\.js|HTML|CSS|JavaScript|TypeScript|Responsive Design|Bootstrap|Tailwind CSS|GitHub|Git|Python|SQL|Core Java|Java|Spring Boot|Microservices|REST APIs?|Data structures and algorithms|DSA|Multithreading|Concurrency|System design|Distributed systems|Testing|Cloud infrastructure|Kubernetes|Docker|AWS|Data Science|Machine Learning)\b/gi;

export function contextualSkills(text: string) {
  const required: FieldEvidence[] = [], preferred: FieldEvidence[] = [], mentioned: FieldEvidence[] = [];
  const groups: NonNullable<StructuredFields['skillGroups']> = [];
  for (const line of text.split(/\n|(?<=[.!?])\s+(?=[A-Z])/)) {
    const skills = [...new Set(line.replace(/#[\w-]+/g, '').match(skillPattern) ?? [])];
    if (!skills.length) continue;
    const optional = /preferred|nice to have|bonus|\ba plus\b/i.test(line);
    const mandatory = /required|must have|strong basics|understanding of|knowledge of|proficien/i.test(line);
    const alternative = skills.length > 1 && /any one|\beither\b|\bor\b|\w\s*\/\s*\w/i.test(line);
    if ((mandatory || optional) && (alternative || /\ball of\b/i.test(line)) && skills.length > 1) {
      groups.push({ type: alternative ? 'any_of' : 'all_of', skills, minimumRequired: alternative ? 1 : skills.length, evidence: line.trim(), preferred: optional });
      if (alternative) continue;
    }
    for (const value of skills) (optional ? preferred : mandatory ? required : mentioned).push({
      value, confidence: 'medium', evidence: [line.trim()], method: 'skill-context',
    });
  }
  return { required, preferred, mentioned, groups };
}

export function validRole(title: string): boolean {
  const clean = title.replace(/\s+/g, ' ').trim();
  return /\b(?:intern|developer|engineer|analyst|designer|manager|scientist|executive|researcher|assistant|trainee)\b/i.test(clean) &&
    !/^(?:urgent|hiring|we are|apply|multiple positions|guaranteed|permanent employment|job offer|it |they |he |she |we |i |our |the |internship\b)/i.test(clean) &&
    !/\b(?:brought me|d them|with 2 batched|dropped to|milliseconds?|queries|standard)\b/i.test(clean);
}

export function refineFields(fields: StructuredFields, draft: OpportunityDraft): StructuredFields {
  const classifiedLinks = classifyLinks(draft);
  const skills = contextualSkills(draft.text);
  const titles = new Set<string>();
  const roleTitles = fields.roleTitles.filter(({ title }) => {
    const key = title.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!validRole(title) || titles.has(key)) return false;
    titles.add(key);
    return true;
  });
  const arrangement = /^(?:remote|work from home|wfh|online)$/i;
  const virtualLocation = typeof fields.location?.value === 'string' && arrangement.test(fields.location.value);
  const both = draft.text.match(/\b(?:online\s*(?:&|and|\/|or)\s*offline|offline\s*(?:&|and|\/|or)\s*online)\b/i);
  const unpaid = draft.text.match(/\bunpaid\b/i);
  const contextual = (entries: FieldEvidence[], approved: FieldEvidence[], optional: boolean) => {
    const validated = entries.filter(item => item.evidence.some(quote =>
      draft.text.toLowerCase().includes(quote.toLowerCase()) &&
      quote.toLowerCase().includes(String(item.value).toLowerCase()) &&
      /preferred|nice to have|bonus|\ba plus\b/i.test(quote) === optional &&
      (optional || /required|must have|strong basics|understanding of|knowledge of|proficien/i.test(quote)) &&
      !/any one|\beither\b|\bor\b|\w\s*\/\s*\w/i.test(quote)));
    return [...validated, ...approved]
      .filter((item, index, all) => all.findIndex(other => String(other.value).toLowerCase().replace(/\.js$/, '') === String(item.value).toLowerCase().replace(/\.js$/, '')) === index);
  };
  return {
    ...fields, classifiedLinks, roleTitles,
    applicationUrls: classifiedLinks.filter(link => link.kind === 'application').map(link =>
      ({ value: link.url, confidence: 'high', evidence: link.evidence, method: 'application-context' })),
    requiredSkills: contextual(fields.requiredSkills, skills.required, false),
    preferredSkills: contextual(fields.preferredSkills, skills.preferred, true),
    skillGroups: skills.groups, mentionedSkills: skills.mentioned,
    location: virtualLocation ? undefined : fields.location,
    workMode: both ? { value: 'Online & offline', confidence: 'high', evidence: [both[0]], method: 'work-mode-keyword' }
      : virtualLocation && fields.workMode.value === 'Unknown' ? fields.location! : fields.workMode,
    stipend: unpaid && fields.stipend?.minimum === undefined && fields.stipend?.maximum === undefined
      ? { payment: 'unpaid', confidence: 'high', evidence: [unpaid[0]] }
      : fields.stipend?.minimum !== undefined && fields.stipend.payment === undefined
        ? { ...fields.stipend, payment: 'paid' } : fields.stipend,
  };
}

export function formatStipend(stipend?: StipendRange): string | undefined {
  if (stipend?.payment === 'unpaid') return 'Unpaid';
  if (stipend?.minimum === undefined && stipend?.maximum === undefined) return;
  const amount = (value: number) => stipend.currency && /^[A-Z]{3}$/.test(stipend.currency)
    ? new Intl.NumberFormat(stipend.currency === 'INR' ? 'en-IN' : undefined, { style: 'currency', currency: stipend.currency, maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(value)
    : new Intl.NumberFormat().format(value);
  const { minimum, maximum, period } = stipend;
  return (minimum !== undefined && maximum !== undefined && minimum !== maximum
    ? `${amount(minimum)}–${amount(maximum)}` : amount((minimum ?? maximum)!)) +
    (period && ['hour', 'month', 'year'].includes(period) ? `/${period}` : '');
}

export function warningSeverity(message: string): 'info' | 'warning' | 'error' {
  if (/application URL|technical_domains/i.test(message)) return 'info';
  if (/failed|timed out|unavailable/i.test(message)) return 'error';
  return /role|hiring_company|conflict|truncat|application email/i.test(message) ? 'warning' : 'info';
}
