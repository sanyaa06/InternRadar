import type { OpportunityType } from '@/src/types/opportunity';

export function classifyOpportunity(text: string): OpportunityType {
  const normalized = text.toLowerCase();
  if (!normalized.trim()) return 'Other';

  const historicalInternship = /\b(?:brought me on|i (?:was|joined|worked|interned)|during (?:my|an) internship|my internship|completed (?:my |an )?internship|as (?:an |a )?intern)\b/i.test(normalized);
  const activeInternship = /\b(?:we(?:'|’)re hiring|we are hiring|hiring (?:an?|for)|apply (?:now|by|at)|applications? (?:are )?(?:open|accepted)|(?:internships?|intern roles?|open roles?|open positions?)\s+(?:are\s+)?(?:open|available)|open (?:internship|intern|summer) (?:role|position|opportunity)|roles?\s*:|summer internship(?:\s+(?:role|position|opening|opportunity|for))?)/i.test(normalized);
  if (historicalInternship && !activeInternship) return 'Technical experience';
  if (/\b(?:looking for (?:an |a )?(?:internship|intern)|seeking (?:an |a )?(?:internship|intern)|open to internship)\b/i.test(normalized)) return 'Networking opportunity';
  if (activeInternship) return 'Internship opening';
  if (/\b(?:planning (?:to hire|to expand the team)|we (?:plan|hope|intend) to hire|will be hiring|looking to hire)\b/i.test(normalized)) return 'Future hiring intention';
  if (/\b(funding|fundraise|funded|seed round|series [a-z]|pre-seed|valuation)\b/.test(normalized)) return 'Funding announcement';
  if (/\b(startup|founded|launching|launched|new venture|beta launch)\b/.test(normalized)) return 'Startup announcement';
  if (/\b(hiring|join our team|open role|recruiting)\b/.test(normalized)) return 'Hiring signal';
  if (/\b(job|role|position|full.?time|part.?time|apply now)\b/.test(normalized)) return 'Job opening';
  if (/\b(network|connect|coffee chat|collaboration|meetup|community|introduce)\b/.test(normalized)) return 'Networking opportunity';
  return 'Other';
}
