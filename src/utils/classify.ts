import type { OpportunityType } from '@/src/types/opportunity';

export function classifyOpportunity(text: string): OpportunityType {
  const normalized = text.toLowerCase();
  if (!normalized.trim()) return 'Other';

  if (/\b(intern|internship|summer analyst|co-op|trainee)\b/.test(normalized)) return 'Internship opening';
  if (/\b(funding|fundraise|funded|seed round|series [a-z]|pre-seed|valuation)\b/.test(normalized)) return 'Funding announcement';
  if (/\b(startup|founded|launching|launched|new venture|beta launch)\b/.test(normalized)) return 'Startup announcement';
  if (/\b(hiring|we're hiring|we are hiring|join our team|open role|recruiting)\b/.test(normalized)) return 'Hiring signal';
  if (/\b(job|role|position|full.?time|part.?time|looking for|apply now)\b/.test(normalized)) return 'Job opening';
  if (/\b(network|connect|coffee chat|collaboration|meetup|community|introduce)\b/.test(normalized)) return 'Networking opportunity';
  return 'Other';
}
