import type { FieldEvidence, Opportunity, OpportunityRole, StructuredFields } from '@/src/types/opportunity';
import { refineFields, validRole } from './quality';

function validatedField(value: unknown, rawText: string): FieldEvidence | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const field = value as Record<string, unknown>;
  const quotes = field.evidence;
  if (!Array.isArray(quotes) || quotes.length === 0 || field.value === undefined || field.value === null) return undefined;
  const valid = quotes.filter((quote): quote is string =>
    typeof quote === 'string' && quote.trim().length > 0 && rawText.toLocaleLowerCase().includes(quote.toLocaleLowerCase()),
  );
  if (valid.length !== quotes.length) return undefined;
  if (!['high', 'medium', 'low'].includes(String(field.confidence)) || typeof field.method !== 'string') return undefined;
  return {
    value: field.value,
    confidence: field.confidence as FieldEvidence['confidence'],
    evidence: valid,
    method: field.method.includes('derived') ? 'ai-derived' : 'ai-extracted',
  };
}

function hasCorrection(corrections: Record<string, unknown>, ...keys: string[]): boolean {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(corrections, key));
}

export function mergeAIExtraction(
  opportunity: Opportunity,
  ai: Record<string, unknown>,
  warnings: string[],
): Opportunity {
  const rawText = opportunity.rawText ?? opportunity.text;
  const corrections = opportunity.userCorrections ?? {};
  const structured: StructuredFields = { ...opportunity.structured };

  const mergeField = (aiKey: string, outputKey: keyof StructuredFields, correctionKey = outputKey as string) => {
    if (hasCorrection(corrections, aiKey, correctionKey) || !Object.prototype.hasOwnProperty.call(ai, aiKey)) return;
    const value = validatedField(ai[aiKey], rawText);
    if (value) Object.assign(structured, { [outputKey]: value });
    else if (ai[aiKey] === null || (typeof ai[aiKey] === 'object' && ai[aiKey] !== null &&
      /^(?:unknown|not (?:identified|specified)|n\/a)$/i.test(String((ai[aiKey] as Record<string, unknown>).value ?? '')))) {
      if (outputKey === 'hiringCompanyName' || outputKey === 'location' || outputKey === 'duration' ||
          outputKey === 'startDate' || outputKey === 'applicationDeadline') {
        delete structured[outputKey as 'hiringCompanyName' | 'location' | 'duration' | 'startDate' | 'applicationDeadline'];
      } else if (outputKey === 'workMode') {
        structured.workMode = { value: 'Unknown', confidence: 'low', evidence: [], method: 'work-mode-unidentified' };
      }
    }
  };

  mergeField('hiring_company_name', 'hiringCompanyName');
  const activeRecruitment = /\b(?:we(?:'|’)re hiring|we are hiring|hiring (?:an?|for)|applications? (?:are )?(?:open|accepted)|(?:internships?|intern roles?|open roles?|open positions?)\s+(?:are\s+)?(?:open|available)|open (?:internship|role|position)|roles?\s*:|apply (?:now|here|at|by)|join (?:our|the) team)/i.test(rawText);
  if (!hasCorrection(corrections, 'hiring_company_name', 'hiringCompanyName') && !activeRecruitment) {
    delete structured.hiringCompanyName;
  }
  // A platform mention alone cannot confirm a deterministic employer guess.
  const hiring = structured.hiringCompanyName;
  if (!hasCorrection(corrections, 'companyType', 'company_type') &&
      !hiring && /\bGoogle Forms?\b/i.test(rawText)) {
    structured.companyType = { value: 'Unknown', confidence: 'low', evidence: [], method: 'company-type-unidentified' };
  }
  mergeField('author_employer', 'authorEmployer');
  mergeField('company_type', 'companyType');
  mergeField('location', 'location');
  mergeField('work_mode', 'workMode');
  mergeField('duration', 'duration');
  mergeField('start_date', 'startDate');
  mergeField('application_deadline', 'applicationDeadline');

  if (!hasCorrection(corrections, 'role_titles', 'roleTitles') && Object.prototype.hasOwnProperty.call(ai, 'role_titles')) {
    const roles: OpportunityRole[] = Array.isArray(ai.role_titles) ? ai.role_titles.flatMap((item, index) => {
      if (!item || typeof item !== 'object') return [];
      const role = item as Record<string, unknown>;
      if (typeof role.title !== 'string' || !role.title.trim() || !validRole(role.title.trim()) || !Array.isArray(role.evidence)) return [];
      const evidence = role.evidence.filter((quote): quote is string =>
        typeof role.title === 'string' && typeof quote === 'string' && quote.trim().length > 0 && rawText.toLocaleLowerCase().includes(quote.toLocaleLowerCase()),
      );
      if (!evidence.length || evidence.length !== role.evidence.length) return [];
      return [{
        id: typeof role.id === 'string' ? role.id : `ai-role-${index + 1}`,
        title: role.title.trim(), method: 'ai-extracted',
        confidence: role.confidence === 'high' || role.confidence === 'medium' ? role.confidence : 'low', evidence,
      }];
    }) : [];
    structured.roleTitles = roles;
  }

  const mergeArray = (aiKey: string, outputKey: keyof StructuredFields) => {
    if (hasCorrection(corrections, aiKey, outputKey as string) || !Object.prototype.hasOwnProperty.call(ai, aiKey)) return;
    const values = Array.isArray(ai[aiKey]) ? (ai[aiKey] as unknown[])
      .map((item) => validatedField(item, rawText))
      .filter((item): item is FieldEvidence => Boolean(item)) : [];
    Object.assign(structured, { [outputKey]: values });
  };

  mergeArray('industry', 'industry');
  mergeArray('technical_domains', 'technicalDomains');
  mergeArray('required_skills', 'requiredSkills');
  mergeArray('preferred_skills', 'preferredSkills');
  mergeArray('eligibility', 'eligibilityRequirements');
  mergeArray('application_methods', 'applicationMethods');
  structured.applicationMethods = structured.applicationMethods.filter(method =>
    method.method !== 'ai-extracted' || method.evidence.some(quote =>
      /\b(?:apply|application|email|dm|message|comment|submit|send|form)\b/i.test(quote)));
  if (!hasCorrection(corrections, 'hiringCompanyName', 'hiring_company_name')) {
    const candidate = structured.hiringCompanyName;
    if (typeof candidate?.value === 'string' && /^(?:unknown|not (?:identified|specified)|n\/a)$/i.test(candidate.value)) {
      delete structured.hiringCompanyName;
    }
  }

  // Model-derived links/emails are accepted only if they were present in captured input.
  const sourceLinks = new Set([
    ...(opportunity.externalLinks ?? []),
    ...(rawText.match(/https?:\/\/[^\s),.;]+/gi) ?? []),
  ]);
  if (!hasCorrection(corrections, 'application_urls', 'applicationUrls') && Array.isArray(ai.application_urls)) {
    const urls = (ai.application_urls as unknown[]).flatMap((item) => {
      const value = validatedField(item, rawText);
      const url = value?.value as string | undefined;
      return typeof url === 'string' && sourceLinks.has(url) && value ? [value] : [];
    });
    if (urls.length) structured.applicationUrls = urls;
  }
  if (!hasCorrection(corrections, 'application_emails', 'applicationEmails') && Array.isArray(ai.application_emails)) {
    const emails = (ai.application_emails as unknown[]).flatMap((item) => {
      const value = validatedField(item, rawText);
      const email = value?.value as string | undefined;
      return typeof email === 'string' && rawText.toLocaleLowerCase().includes(email.toLocaleLowerCase()) && value ? [value] : [];
    });
    if (emails.length) structured.applicationEmails = emails;
  }

  // Deterministic parsing wins for concrete numbers; AI fills only missing portions with direct evidence.
  if (!hasCorrection(corrections, 'stipend', 'stipendMinimum', 'stipendMaximum')) {
    const minField = validatedField(ai.stipend_minimum, rawText);
    const maxField = validatedField(ai.stipend_maximum, rawText);
    const currencyField = validatedField(ai.currency, rawText);
    const periodField = validatedField(ai.stipend_period, rawText);
    const min = typeof minField?.value === 'number' && Number.isFinite(minField.value) ? minField.value : undefined;
    const max = typeof maxField?.value === 'number' && Number.isFinite(maxField.value) ? maxField.value : undefined;
    if (min !== undefined || max !== undefined) {
      const previous = structured.stipend;
      structured.stipend = {
        minimum: previous?.minimum ?? min,
        maximum: previous?.maximum ?? max,
        currency: previous?.currency ?? (typeof currencyField?.value === 'string' ? currencyField.value : undefined),
        period: previous?.period ?? (typeof periodField?.value === 'string' ? periodField.value as NonNullable<StructuredFields['stipend']>['period'] : undefined),
        confidence: previous?.confidence ?? 'medium',
        evidence: previous?.evidence.length ? previous.evidence : [minField, maxField, currencyField, periodField]
          .flatMap((field) => Array.isArray(field?.evidence) ? field.evidence as string[] : []),
      };
    }
  }

  const candidateCategory = validatedField(ai.opportunity_category, rawText)?.value;
  const categories = ['Internship opening', 'Technical experience', 'Future hiring intention', 'Job opening', 'Startup announcement', 'Funding announcement', 'Hiring signal', 'Networking opportunity', 'Other'];
  const historical = /\b(?:brought me on|during (?:my|an) internship|my internship|completed (?:my |an )?internship|as (?:an |a )?intern)\b/i.test(rawText);
  const active = /\b(?:we(?:'|’)re hiring|we are hiring|hiring (?:an?|for)|applications? (?:are )?(?:open|accepted)|open (?:internship|role|position)|apply (?:now|here|at|by)|join (?:our|the) team)/i.test(rawText);
  const category = !hasCorrection(corrections, 'category') && typeof candidateCategory === 'string' && categories.includes(candidateCategory)
    ? (candidateCategory === 'Internship opening' && historical && !active ? 'Technical experience' : candidateCategory) as Opportunity['category']
    : opportunity.category;

  const refined = refineFields(structured, { ...opportunity, text: rawText });
  if (Array.isArray(ai.skill_groups) && !hasCorrection(corrections, 'skillGroups', 'skill_groups')) {
    const groups = refined.skillGroups ?? [];
    for (const item of ai.skill_groups) {
      if (!item || typeof item !== 'object') continue;
      const { type, skills, minimum_required: minimumRequired, evidence, preferred } = item;
      if ((type !== 'any_of' && type !== 'all_of') || typeof evidence !== 'string' ||
          !Array.isArray(skills) || skills.length < 2 || new Set(skills).size !== skills.length ||
          !Number.isInteger(minimumRequired) || minimumRequired < 1 || minimumRequired > skills.length ||
          (type === 'all_of' && minimumRequired !== skills.length) ||
          !rawText.toLowerCase().includes(evidence.toLowerCase()) ||
          !skills.every(skill => typeof skill === 'string' && skill.trim() && evidence.toLowerCase().includes(skill.toLowerCase())) ||
          !(type === 'any_of' ? /\bor\b|\beither\b|any one|\//i : /\ball\b|\band\b/i).test(evidence)) continue;
      if (!groups.some(group => group.evidence === evidence)) groups.push({ type, skills, minimumRequired, evidence, preferred: preferred === true });
    }
    refined.skillGroups = groups;
    const alternatives = new Set(groups.filter(group => group.type === 'any_of').flatMap(group => group.skills.map(skill => skill.toLowerCase().replace(/\.js$/, ''))));
    refined.requiredSkills = refined.requiredSkills.filter(skill => !alternatives.has(String(skill.value).toLowerCase().replace(/\.js$/, '')));
  }
  const payment = validatedField(ai.stipend_payment, rawText);
  if (payment?.value === 'unpaid' && payment.evidence.some(quote => /\bunpaid\b|\bwithout (?:a )?stipend\b/i.test(quote)) && !refined.stipend) {
    refined.stipend = { payment: 'unpaid', confidence: payment.confidence, evidence: payment.evidence };
  }
  for (const key of Object.keys(corrections)) {
    if (key in structured && key !== 'applicationUrls') Object.assign(refined, { [key]: structured[key as keyof StructuredFields] });
  }
  return { ...opportunity, category, structured: refined, aiWarnings: [...warnings] };
}
