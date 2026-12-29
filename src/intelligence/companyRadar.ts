import { publicUrl } from '@/src/intelligence/quality';
import type { Application } from '@/src/types/application';

export const COMPANY_CATEGORIES = ['Startup', 'Scale-up', 'Big Tech', 'Established enterprise', 'Unknown'] as const;
export type CompanyCategory = typeof COMPANY_CATEGORIES[number];

export async function radarApi<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:8000/api/v1/discovery${path}`, {
    method, signal: AbortSignal.timeout(8000),
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => undefined) as { detail?: unknown } | undefined;
    throw new Error(typeof error?.detail === 'string' ? error.detail : 'The local discovery request could not be completed.');
  }
  return response.json() as Promise<T>;
}

export function syncRadarTracker(records: Application[]) {
  return radarApi('/daily-radar/tracker', 'PUT', records.slice(0, 5000).map(item => {
    const history = item.activity.filter(event => ['Application submitted', 'Outreach sent', 'Follow-up sent'].includes(event.type));
    const contacted = !['Shortlisted', 'Preparing application'].includes(item.status);
    const dates = [item.submittedDate, item.firstOutreachDate, item.lastContactDate,
      ...history.map(event => event.metadata?.date || event.timestamp)].filter((value): value is string => !!value).sort();
    const site = item.companyWebsite && publicUrl(item.companyWebsite);
    return { company: item.company, startup_id: item.startupId || '',
      domain: site ? new URL(site).hostname.replace(/^www\./, '') : '',
      contacted_at: dates.at(-1) ?? (contacted ? item.updatedAt : null) };
  }));
}
