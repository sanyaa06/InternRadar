import type { Opportunity, Confidence } from '@/src/types/opportunity';

export interface OpportunityFilters {
  search: string;
  companyType: 'All' | string;
  category: 'All' | string;
  technicalDomain: 'All' | string;
  workMode: 'All' | string;
  industry: 'All' | string;
  confidence: 'All' | Confidence;
  sort: 'recent' | 'company' | 'deadline';
}

export function filterAndSortOpportunities(records: Opportunity[], filters: OpportunityFilters): Opportunity[] {
  const search = filters.search.trim().toLowerCase();
  const filtered = records.filter((item) => {
    const structure = item.structured;
    const company = typeof structure?.hiringCompanyName?.value === 'string'
      ? structure.hiringCompanyName.value
      : item.companyName ?? '';
    const roles = structure?.roleTitles?.map((role) => role.title).join(' ') ?? '';
    const skills = [
      ...(structure?.requiredSkills ?? []).map((item) => String(item.value)),
      ...(structure?.preferredSkills ?? []).map((item) => String(item.value)),
    ].join(' ');
    const industries = structure?.industry?.map((item) => String(item.value)).join(' ') ?? '';
    const domains = structure?.technicalDomains?.map((item) => String(item.value)).join(' ') ?? '';
    const location = typeof structure?.location?.value === 'string' ? structure.location.value : '';
    const haystack = `${company} ${item.authorName ?? ''} ${roles} ${skills} ${industries} ${location} ${item.rawText ?? item.text}`.toLowerCase();

    if (search && !haystack.includes(search)) return false;
    if (filters.companyType !== 'All' && String(structure?.companyType?.value ?? 'Unknown') !== filters.companyType) return false;
    if (filters.category !== 'All' && item.category !== filters.category) return false;
    if (filters.technicalDomain !== 'All' && !structure?.technicalDomains?.some((item) => String(item.value) === filters.technicalDomain)) return false;
    if (filters.workMode !== 'All' && String(structure?.workMode?.value ?? 'Unknown') !== filters.workMode) return false;
    if (filters.industry !== 'All' && !structure?.industry?.some((item) => String(item.value) === filters.industry)) return false;
    if (filters.confidence !== 'All' && structure?.extractionConfidence !== filters.confidence) return false;
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (filters.sort === 'company') {
      const aCompany = typeof a.structured?.hiringCompanyName?.value === 'string' ? a.structured.hiringCompanyName.value : a.companyName ?? '';
      const bCompany = typeof b.structured?.hiringCompanyName?.value === 'string' ? b.structured.hiringCompanyName.value : b.companyName ?? '';
      return aCompany.localeCompare(bCompany);
    }
    if (filters.sort === 'deadline') {
      const aDeadline = typeof a.structured?.applicationDeadline?.value === 'string' ? a.structured.applicationDeadline.value : '';
      const bDeadline = typeof b.structured?.applicationDeadline?.value === 'string' ? b.structured.applicationDeadline.value : '';
      if (!aDeadline && bDeadline) return 1;
      if (aDeadline && !bDeadline) return -1;
      return aDeadline.localeCompare(bDeadline);
    }
    return (b.capturedAt ?? '').localeCompare(a.capturedAt ?? '');
  });
}
