import { careersAdapter, radarCapture, recognizeSource, wellfoundListingKey } from '../intelligence/sourceCapture';

export const DESTINATIONS = ['Today', 'Radar', 'Discover', 'Saved', 'Tracker', 'Inbox', 'Watchlist', 'Contacts', 'My profile', 'Settings'] as const;
export type Destination = typeof DESTINATIONS[number];
export const COMPANY_TABS = ['Overview', 'Research', 'Contacts', 'Outreach'] as const;
export type CompanyTab = typeof COMPANY_TABS[number];
export interface Route {
  page: Destination;
  company?: string;
  companyTab?: CompanyTab;
  opportunity?: string;
  application?: string;
  listing?: string;
  composer?: boolean;
  draft?: string;
  setup?: boolean;
}

export function routeQuery(route: Route): string {
  const params = new URLSearchParams({ page: route.page });
  for (const key of ['company', 'companyTab', 'opportunity', 'application', 'draft'] as const) {
    if (route[key]) params.set(key, route[key]);
  }
  if (route.composer) params.set('composer', '1');
  if (route.setup) params.set('setup', '1');
  if (route.listing && wellfoundListingKey(route.listing)) params.set('listing', route.listing);
  return params.toString();
}

export function readRoute(query: string, fallback: Destination): Route {
  const params = new URLSearchParams(query);
  const id = (key: string) => params.get(key)?.match(/^[a-z0-9_-]{1,100}$/i)?.[0];
  const company = id('company');
  const application = id('application');
  const opportunity = id('opportunity');
  const listing = params.get('listing') ?? '';
  const page = DESTINATIONS.find(value => value === params.get('page')) ?? fallback;
  return {
    page: company && page !== 'Watchlist' ? 'Discover' : application ? 'Tracker' : opportunity ? 'Saved' : page,
    company, opportunity, application,
    listing: wellfoundListingKey(listing) ? listing : undefined,
    companyTab: COMPANY_TABS.find(value => value === params.get('companyTab')),
    composer: params.get('composer') === '1',
    draft: id('draft'),
    setup: params.get('setup') === '1',
  };
}

export function openWorkspace(route: Route) {
  return browser.tabs.create({ url: `${browser.runtime.getURL('/workspace.html')}?${routeQuery(route)}` });
}

export const ASSISTANT_HANDOFF = 'internradar_assistant_handoff';
export interface AssistantHandoff {
  id: string;
  tabId: number;
  windowId: number;
  url?: string;
  route: Route;
  pick?: boolean;
}

export async function openAssistant(tab: { id: number; windowId: number; url?: string }, route: Route, pick = false) {
  // Invoke the Chrome API synchronously while the popup still has the click gesture.
  const opening = browser.sidePanel.open({ windowId: tab.windowId });
  const handoff = { ...tab, tabId: tab.id, id: crypto.randomUUID(), route, pick };
  await Promise.all([opening, browser.storage.session.set({ [ASSISTANT_HANDOFF]: handoff })]);
}

export function popupSource(url = '', extensionUrl?: string) {
  const radar = radarCapture(url, extensionUrl);
  if (radar.kind === 'workspace') return { label: radar.title, action: 'Open assistant' };
  const adapter = recognizeSource(url);
  if (radar.kind === 'linkedin') return { label: 'LinkedIn', action: 'Pick a post', pick: true };
  if (wellfoundListingKey(url)) return { label: 'Wellfound', action: 'Research opportunity' };
  if (radar.kind === 'guide') return { label: radar.title, action: 'Open assistant', hint: radar.hint };
  if (radar.kind === 'company' || radar.kind === 'job') return { label: adapter.source, action: radar.title };
  if (careersAdapter.pageType(url) === 'job') return { label: 'Company careers', action: 'Capture opportunity' };
  return { label: 'Other website', action: 'Bookmark page' };
}
