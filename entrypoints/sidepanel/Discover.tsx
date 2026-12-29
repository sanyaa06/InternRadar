import { COMPANY_CATEGORIES, type CompanyCategory } from '@/src/intelligence/companyRadar';
import { Contribution } from './Contribution';
import { PanelDialog } from './PanelDialog';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Application, ApplicationDraft } from '@/src/types/application';
import { applicationLink, blankApplication } from '@/src/storage/applications';
import { CompanyResearch } from './CompanyResearch';
import { COMPANY_TABS, openWorkspace, type CompanyTab } from '@/src/ui/navigation';
import { Pagination, Tabs } from '@/src/ui/Primitives';
import { gmailMessages, outreachDrafts, type GmailMessage, type OutreachDraft } from '@/src/storage/outreach';
import { useComposer } from './OutreachComposer';
import { useCareerProfile } from '@/src/storage/careerProfile';
import { ContactIntelligence } from './ContactIntelligence';
import { ComposeEmailButton } from './OutreachComposer';

interface Signal {
  id: string;
  kind: string;
  url: string;
  excerpt: string;
  published?: string;
  freshness: string;
  opening: boolean;
}
interface Company {
  id: string;
  name: string;
  category?: CompanyCategory;
  category_reason?: string;
  category_override?: CompanyCategory;
  category_source?: string;
  relationships?: { kind: string; name: string; source_url: string; excerpt: string }[];
  board_hiring?: {
    provider: string; board_url: string; status: string; last_refresh?: string;
    jobs: { title: string; url: string; kind: string }[];
    historical: { title: string; url: string; kind: string }[];
  };
  domain?: string;
  description: string;
  website?: string;
  source_url: string;
  location?: string;
  remote?: string;
  industry?: string;
  company_status?: string;
  founded?: number;
  founder?: string;
  stage?: string;
  size?: number;
  domains?: string[];
  sources: string[];
  notes: string;
  watchlist: boolean;
  dismissed: boolean;
  confirmed_internship: boolean;
  score: number;
  technical_fit: number | null;
  opportunity_signals: number | null;
  outreach_suitability: number | null;
  matching_method: string;
  has_research: boolean;
  coverage: number;
  components: Record<string, number | null>;
  reasons: string[];
  missing: string[];
  signals: Signal[];
  query_relevance?: number;
  search_rank?: number;
  identity_review?: string;
  match_type?: string;
  identity_type?: string;
  matching_evidence?: { url: string; terms: string[]; excerpt: string; source: string; cache: string; retrieved?: string }[];
  evidence?: { id: string; field: string; url: string; excerpt: string; retrieved: string }[];
}
interface Run {
  id: string; started: string; completed?: string; status: string; processed: number; discovered: number;
  updated: number; signals: number; duplicates: number; ai_requests: number; cache_hits: number; errors: string[]; sources: string[];
  mode?: string; searches?: number; downloads?: number; retrieved_bytes?: number; ai_deferred?: number;
  channels?: Record<string, { status: string; candidates: number; documents?: number; cache?: string; retrieved?: string; error?: string;
    requests?: number; successful_requests?: number; cache_hits?: number; rejected?: number; new_companies?: number; web_only_new_companies?: number; rejection_reasons?: Record<string, number>;
    source_types?: Record<string, number>; candidate_rejected?: number; awaiting_verification?: number; stop_reason?: string }>;
  search_id?: string; query?: string; relevant?: number; existing_matches?: number; new_matches?: number;
  documents_retrieved?: number; web_requests?: number; coverage_notes?: string[];
  search?: { normalized: string; variants: string[]; intent: { industry?: string; technical_domain?: string;
    concepts: string[]; keywords: string[]; related_concepts: string[]; mandatory: Record<string, unknown>; soft: Record<string, unknown> } };
}
interface Source { id: string; name: string; url?: string; type: string; enabled: boolean; last_success?: string; last_error?: string }
interface Preferences {
  interests: string[]; stages: string[]; locations: string[]; opportunities: string[];
  max_team_size: number; prioritize_lesser_known: boolean; exclude_dismissed: boolean; avoid_contacted: boolean;
  scheduled: boolean; interval_hours: number; max_companies: number; max_sources: number; max_documents: number;
  concurrency: number; timeout_seconds: number; max_bytes: number; ai_budget: number; weights: Record<string, number>;
  search_budget: number; web_daily_budget: number; web_monthly_budget: number; candidates_per_query: number; catalog_max_bytes: number; cache_hours: number; mode: Mode; channels: Channel[];
}
const CHANNELS = ['search', 'event', 'directory', 'community', 'grants'] as const;
type Channel = typeof CHANNELS[number];
const VIEWS = { results: 'Results', new: 'New', library: 'Library', watchlist: 'Watchlist' } as const;
type View = keyof typeof VIEWS;
type LibraryFilter = 'active' | 'internship' | 'dismissed' | 'review';
type ProviderStatus = { providers: { id: string; available: boolean; scope?: string; reason?: string;
  usage?: { day: number; month: number; next_request?: string; reason?: string }; daily_limit?: number; monthly_limit?: number }[] };
type Mode = 'quick' | 'balanced' | 'deep';
type DocumentCompany = {
  name: string; excerpt: string; location?: string; industry?: string; stage?: string; website?: string;
  reason?: string; confidence: string;
};
type SuggestedCompany = { name: string; excerpt: string; url: string };
interface QueryRecord {
  id: string; query: string; status: string; executed: string;
  provider: string; run_id: string;
  results: ({ name: string | null; title?: string; url: string; excerpt: string; kind?: string; cache?: string; retrieved?: string;
    document_type?: string; companies?: DocumentCompany[]; review: DocumentCompany[];
    rejected_candidates?: { name?: string; reason: string }[] } | { error: string })[];
}
interface ImportPreview {
  records: { name: string; source_url: string; excerpt: string }[];
  errors: { row: number; fields: string[] }[];
  duplicates: number;
}

const SCORE_LABELS: Record<string, string> = {
  technical: 'Technical relevance', signals: 'Signal strength', stage_size: 'Stage and size',
  location: 'Location', freshness: 'Evidence freshness',
};
const PAGE = 15;

async function api<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`http://127.0.0.1:8000/api/v1/discovery${path}`, {
    method, signal: signal ?? AbortSignal.timeout(8000),
    ...(data === undefined ? {} : { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.detail === 'string' ? body.detail :
      response.status === 422 ? 'Check the submitted fields. Ranking weights must sum to 100.' : `Discovery request failed (${response.status}).`);
  }
  return await response.json() as T;
}

function Link({ url, children }: { url?: string; children: string }) {
  const href = applicationLink(url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : null;
}

export function startupDraft(company: Pick<Company, 'id' | 'name' | 'website' | 'source_url' | 'location'>): ApplicationDraft {
  return { ...blankApplication(), startupId: company.id, company: company.name, companyWebsite: company.website,
    originalUrl: company.source_url, location: company.location, category: 'Cold outreach', source: 'Other' };
}

function tracked(records: Application[], company: Company) {
  return records.filter(record => record.startupId === company.id || (
    record.companyWebsite && company.domain &&
    new URL(record.companyWebsite).hostname.replace(/^www\./, '') === company.domain));
}

export function Discover({ records, onTrack, openCompanyId, linkedinContext, watchlistOnly = false, companyTab, onCompanyNavigate }: {
  records: Application[]; onTrack: (draft: ApplicationDraft) => void; openCompanyId?: string;
  linkedinContext?: DiscoverLinkedInContext;
  watchlistOnly?: boolean;
  companyTab?: CompanyTab;
  onCompanyNavigate?: (id: string | undefined, tab: CompanyTab) => void;
}) {
  const [preferences, setPreferences] = useState<Preferences>();
  const profile = useCareerProfile()?.profile;
  const suggestedQuery = profile ? [profile.roles[0] || profile.career.interests[0] || profile.industries[0],
    profile.career.opportunity_types[0], profile.career.cities[0] || profile.career.countries[0]].filter(Boolean).join(' ') : '';
  const [sources, setSources] = useState<Source[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [classification, setClassification] = useState<CompanyCategory | "">("");
  const [pageResult, setPageResult] = useState<{ key: string; items: Company[]; total: number; category_counts?: Partial<Record<CompanyCategory, number>> }>();
  const [resultError, setResultError] = useState<{ key: string; message: string }>();
  const [activeRunId, setActiveRunId] = useState<string>();
  const [selectedRun, setSelectedRun] = useState<Run>();
  const selectionVersion = useRef(0);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>(watchlistOnly ? 'watchlist' : 'results');
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('active');
  const [location, setLocation] = useState('');
  const [stage, setStage] = useState('');
  const [sort, setSort] = useState('relevance');
  const [researched, setResearched] = useState(false);
  const [page, setPage] = useState(0);
  const [detail, setDetail] = useState<Company>();
  const [localCompanyTab, setLocalCompanyTab] = useState<CompanyTab>('Overview');
  const section = companyTab ?? localCompanyTab;
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState('');
  const [showImport, setShowImport] = useState(false);
  const [mode, setMode] = useState<Mode>();
  const [channels, setChannels] = useState<Channel[]>();
  const [scanQuery, setScanQuery] = useState('');
  const [queries, setQueries] = useState<QueryRecord[]>([]);
  const [suggested, setSuggested] = useState<Record<string, SuggestedCompany[]>>({});
  const [selectedQueries, setSelectedQueries] = useState<{ runId: string; items: QueryRecord[] }>();
  const [olderRuns, setOlderRuns] = useState<Run[]>([]);
  const [historyOffset, setHistoryOffset] = useState(20);
  const [historyComplete, setHistoryComplete] = useState(false);
  const [importSource, setImportSource] = useState<{ name?: string; url?: string; excerpt?: string }>();
  const [providerStatus, setProviderStatus] = useState<ProviderStatus>();
  const [bulk, setBulk] = useState<ImportPreview>();
  const lastRun = runs[0];
  const activeRun = selectedRun?.id === activeRunId ? selectedRun : runs.find(run => run.id === activeRunId);
  const running = lastRun?.status === 'running' || activeRun?.status === 'running';
  const params = new URLSearchParams({ sort, limit: String(PAGE), offset: String(page * PAGE) });
  if (view === 'results' && activeRun?.search_id) params.set('search_id', activeRun.search_id);
  if (view === 'new' && activeRunId) params.set('new_run_id', activeRunId);
  if (view === 'library' || view === 'watchlist') {
    params.set('q', query); params.set('location', location); params.set('stage', stage);
  }
  if (view === 'watchlist') params.set('watchlist', 'true');
  if (view === 'library' && libraryFilter !== 'active') params.set(libraryFilter, 'true');
  if (classification) params.set('category', classification);
  if (researched) params.set('researched', 'true');
  const listURL = view === 'results' && !activeRun?.search_id || view === 'new' && !activeRunId
    ? '' : `/companies?${params}`;
  const resultKey = listURL ? JSON.stringify([view, listURL, activeRun?.status, reload]) : '';
  const currentResult = pageResult?.key === resultKey ? pageResult : undefined;
  const currentError = resultError?.key === resultKey ? resultError.message : undefined;
  const loading = Boolean(listURL && !currentResult && !currentError) || activeRun?.status === 'running' && (view === 'results' || view === 'new');
  const total = currentResult?.total ?? 0;

  useEffect(() => {
    let stopped = false;
    let poll: number | undefined;
    const controller = new AbortController();
    async function status() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
        const [nextSources, nextRuns, nextQueries] = await Promise.all([api<Source[]>('/sources', 'GET', undefined, signal),
          api<Run[]>('/runs', 'GET', undefined, signal), api<QueryRecord[]>('/queries', 'GET', undefined, signal)]);
        if (stopped) return;
        setSources(nextSources);
        setRuns(previous => {
          const incoming = new Set(nextRuns.map(run => run.id));
          return [...nextRuns, ...previous.filter(run => !incoming.has(run.id))]
            .sort((left, right) => right.started.localeCompare(left.started)).slice(0, 20);
        });
        if (selectionVersion.current === 0) {
          const recent = nextRuns.find(run => run.search_id);
          if (recent) {
            selectionVersion.current++;
            setActiveRunId(recent.id);
            setScanQuery(value => value || recent.query || '');
          }
        }
        setQueries(nextQueries);
        poll = window.setTimeout(status, nextRuns[0]?.status === 'running' ? 1500 : 12000);
      } catch {
        if (!stopped) poll = window.setTimeout(status, 12000);
      }
    }
    void api<Preferences>('/preferences', 'GET', undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      .then(value => { if (!stopped) setPreferences(value); })
      .catch(() => { if (!stopped) setError('Discovery backend unavailable. Start FastAPI and retry.'); });
    void status();
    void api<NonNullable<typeof providerStatus>>('/search/status', 'GET', undefined, controller.signal)
      .then(value => { if (!stopped) setProviderStatus(value); }).catch(() => undefined);
    return () => { stopped = true; controller.abort(); window.clearTimeout(poll); };
  }, []);

  useEffect(() => {
    if (!activeRunId) return;
    const controller = new AbortController();
    let poll: number | undefined;
    async function updateRun() {
      try {
        const current = await api<Run>(`/runs/${activeRunId}`, 'GET', undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        if (controller.signal.aborted) return;
        setSelectedRun(current);
        setRuns(previous => previous.map(run => run.id === current.id ? current : run));
        if (current.status === 'running') poll = window.setTimeout(updateRun, 1000);
        else {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
          void api<ProviderStatus>('/search/status', 'GET', undefined, signal)
            .then(value => { if (!controller.signal.aborted) setProviderStatus(value); }).catch(() => undefined);
          void api<QueryRecord[]>(`/queries?limit=100&run_id=${current.id}`, 'GET', undefined, signal)
            .then(value => { if (!controller.signal.aborted) setSelectedQueries({ runId: current.id, items: value }); })
            .catch(() => undefined);
        }
      } catch {
        if (!controller.signal.aborted) poll = window.setTimeout(updateRun, 4000);
      }
    }
    void updateRun();
    return () => { controller.abort(); window.clearTimeout(poll); };
  }, [activeRunId]);

  useEffect(() => {
    if (!listURL) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<{ items: Company[]; total: number; category_counts?: Partial<Record<CompanyCategory, number>> }>(listURL, 'GET', undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
        .then(result => { if (!controller.signal.aborted) setPageResult({ ...result, key: resultKey }); })
        .catch(caught => {
          if (!controller.signal.aborted) setResultError({ key: resultKey, message: caught instanceof Error ? caught.message : 'Could not load this view.' });
        });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [listURL, resultKey]);

  useEffect(() => {
    if (!openCompanyId || detail?.id === openCompanyId) return;
    let active = true;
    void api<Company>(`/companies/${openCompanyId}`).then(company => {
      if (active) { setDetail(company); setNotes(company.notes ?? ''); if (!watchlistOnly) setView('library'); }
    }).catch(caught => { if (active) setError(caught instanceof Error ? caught.message : 'Could not open the company.'); });
    return () => { active = false; };
  }, [openCompanyId]);

  async function action(work: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await work(); }
    catch (caught) { setError(caught instanceof Error && caught.message !== 'Failed to fetch' ? caught.message : 'Could not reach the discovery backend.'); }
    finally { setBusy(false); }
  }

  const refresh = useCallback(() => setReload(value => value + 1), []);
  const selectedChannels = channels ?? preferences?.channels ?? CHANNELS.filter(channel => channel !== "grants");
  const mark = (company: Company, key: 'watchlist' | 'dismiss', enabled: boolean) => action(async () => {
    const updated = await api<Company>(`/companies/${company.id}/${key}`, 'POST', { enabled });
    if (detail?.id === updated.id) setDetail(updated);
    refresh();
  });
  const showDetail = (company: Company, tab: CompanyTab = 'Overview') => action(async () => {
    const value = await api<Company>(`/companies/${company.id}`);
    setDetail(value); setNotes(value.notes ?? ''); setLocalCompanyTab(tab);
    onCompanyNavigate?.(value.id, tab);
  });
  const closeDetail = () => { setDetail(undefined); setNotice(''); onCompanyNavigate?.(undefined, 'Overview'); };
  function showView(next: View, run?: Run) {
    if (next === 'results' && !run && !activeRun?.search_id) run = runs.find(item => item.search_id);
    selectionVersion.current++;
    setView(next);
    setSort(next === 'results' ? 'relevance' : next === 'new' ? 'recent' : 'score');
    setPage(0);
    setResearched(false);
    if (run) {
      setSelectedRun(run);
      setActiveRunId(run.id);
      if (run.query) setScanQuery(run.query);
    } else if (next === 'new' && !activeRunId && lastRun) {
      setSelectedRun(lastRun);
      setActiveRunId(lastRun.id);
    }
  }

  function startSearch(refreshSources: boolean) {
    const term = (refreshSources ? activeRun?.query : scanQuery)?.trim();
    if (!term) return;
    const version = ++selectionVersion.current;
    void action(async () => {
      const run = await api<Run>('/scan', 'POST', {
        mode: mode ?? preferences?.mode ?? 'balanced', channels: selectedChannels, query: term, refresh: refreshSources,
      });
      setRuns(previous => [run, ...previous.filter(item => item.id !== run.id)]);
      if (selectionVersion.current === version) showView('results', run);
    });
  }

  function runDiscovery() {
    const version = ++selectionVersion.current;
    void action(async () => {
      const run = await api<Run>('/scan', 'POST', { mode: mode ?? preferences?.mode ?? 'balanced', channels: selectedChannels });
      setRuns(previous => [run, ...previous.filter(item => item.id !== run.id)]);
      if (selectionVersion.current === version) showView('new', run);
    });
  }

  const history = [...new Map([...runs, ...olderRuns].map(run => [run.id, run])).values()]
    .sort((left, right) => right.started.localeCompare(left.started));
  const displayedQueries = selectedQueries && selectedQueries.runId === activeRunId
    ? selectedQueries.items : queries.filter(query => !activeRunId || query.run_id === activeRunId);
  const verificationQueue = [...new Map(displayedQueries.flatMap(query => query.results.flatMap(result =>
    'error' in result ? [] : (result.review ?? []).map(company => [
      `${company.name.toLowerCase()}: ${result.url}`, { ...company, url: result.url },
    ] as const),
  ))).values()];
  const activeLeads = (currentResult?.items ?? []).filter(company => {
    if (view !== 'new' || !preferences?.avoid_contacted || company.watchlist) return true;
    const dates = tracked(records, company).map(record => record.lastContactDate ?? record.firstOutreachDate ?? record.submittedDate)
      .filter((date): date is string => Boolean(date));
    const last = dates.sort().at(-1);
    return !last || company.signals.some(signal => signal.published && signal.published.slice(0, 10) > last.slice(0, 10));
  });

  return <section className="discovery">
    {!watchlistOnly && <>
    <div className="section-heading"><h2>Startup Radar</h2></div>
    <form className="discovery-form" onSubmit={event => { event.preventDefault(); startSearch(false); }}>
      <label>Search by industry, technology, or location
        <input value={scanQuery} maxLength={220} onChange={event => setScanQuery(event.target.value)} placeholder="Search by role, industry, or location" required />
      </label>
      <div className="tracker-actions">
        <button className="primary-button" disabled={busy || running || !scanQuery.trim()}>Search startups</button>
        {suggestedQuery && <button type="button" className="secondary-button" onClick={() => setScanQuery(suggestedQuery.slice(0, 220))}>Use my preferences</button>}
        <button type="button" className="secondary-button" disabled={busy || running || !activeRun?.query}
          onClick={() => startSearch(true)}>Refresh sources</button>
        <button type="button" className="secondary-button" onClick={() => { setImportSource(undefined); setShowImport(value => !value); }}>{showImport ? 'Close import' : 'Import source'}</button>
      </div>
    </form>
    <nav className="discovery-views" aria-label="Discovery views">
      {(Object.keys(VIEWS) as View[]).map(item => <button key={item} type="button" aria-current={view === item ? 'page' : undefined}
        onClick={() => showView(item)}>{VIEWS[item]}</button>)}
    </nav>
    <details><summary>Advanced search settings</summary><div className="tracker-filters">
      <label>Scan mode<select value={mode ?? preferences?.mode ?? 'balanced'} onChange={event => setMode(event.target.value as Mode)}>
        <option value="quick">Quick</option><option value="balanced">Balanced</option><option value="deep">Deep</option>
      </select></label>
      {CHANNELS.map(channel => <label key={channel}><input type="checkbox" checked={selectedChannels.includes(channel)} onChange={event =>
        setChannels(event.target.checked ? [...selectedChannels, channel] : selectedChannels.filter(value => value !== channel))} /> {channel}</label>)}
    </div><div className="tracker-actions">
      <button className="secondary-button" disabled={busy || running || !selectedChannels.length} onClick={runDiscovery}>Run discovery scan without a query</button>
    </div></details>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {activeRun && (view === 'results' || view === 'new') && <>
      <p aria-live="polite">{activeRun.query ? `Search “${activeRun.query}”` : 'Discovery scan'} · {activeRun.status === 'running' ? 'Retrieving sources…' :
        activeRun.status === 'partial' ? 'Some sources unavailable' : activeRun.status} · {new Date(activeRun.started).toLocaleString()}</p>
      {view === 'results' && activeRun.search && <details><summary>Parsed search intent</summary>
        <p>Topics · {[...activeRun.search.intent.concepts, ...activeRun.search.intent.keywords].join(', ') || 'Company constraints only'}</p>
        {!!activeRun.search.intent.related_concepts.length && <p>Related terms · {activeRun.search.intent.related_concepts.join(', ')}</p>}
        <p>Required · {intentText(activeRun.search.intent.mandatory)}</p>
        <p>Preferred · {intentText(activeRun.search.intent.soft)}</p>
        <p>Planned query variants · {activeRun.search.variants.join(' · ') || 'External query budget disabled'}</p>
      </details>}
      <details><summary>Source coverage and scan diagnostics</summary>
        <p>{activeRun.sources.length} sources selected · {activeRun.documents_retrieved ?? 0} documents or hits read · {activeRun.cache_hits} cache hits · {activeRun.web_requests ?? 0} web request attempts · {activeRun.ai_requests} AI calls</p>
        <p>{activeRun.processed} processed · {activeRun.relevant ?? 0} query matches · {activeRun.existing_matches ?? 0} existing matches · {activeRun.discovered} new company records</p>
        {Object.entries(activeRun.channels ?? {}).map(([channel, state]) => <div key={channel}>
          <p>{channel} · {state.status} · {state.candidates} eligible candidates
            {state.cache && ` · ${state.cache}`}{state.retrieved && ` · ${new Date(state.retrieved).toLocaleString()}`}{state.error && ` · ${state.error}`}</p>
          {state.requests !== undefined && <p>
            {state.requests} web requests attempted{state.successful_requests !== undefined && ` · ${state.successful_requests} successful`}
            {state.new_companies !== undefined && ` · ${state.new_companies} new companies`}
            {state.web_only_new_companies !== undefined && ` (${state.web_only_new_companies} web-only this scan)`}
            {state.rejected !== undefined && ` · ${state.rejected} rejected documents`} · {state.cache_hits ?? 0} search cache hits
          </p>}
          {state.source_types && <p>{Object.entries(state.source_types).map(([type, count]) => `${count} ${type}`).join(' · ')}</p>}
          {state.candidate_rejected !== undefined && <p>{state.candidate_rejected} company entries rejected · {state.awaiting_verification ?? 0} awaiting verification</p>}
          {state.stop_reason && <p>{state.stop_reason}</p>}
          {!!Object.keys(state.rejection_reasons ?? {}).length && <ul>
            {Object.entries(state.rejection_reasons ?? {}).map(([reason, count]) => <li key={reason}>{reason} · {count}</li>)}
          </ul>}
        </div>)}
      </details>
      {activeRun.coverage_notes?.map(note => <p className="discovery-warning" key={note}>{note}</p>)}
      {activeRun.errors.map((message, index) => <p className="discovery-warning" key={index}>{message}</p>)}
    </>}
    {history.length > 0 && <details><summary>Search and scan history</summary>{history.map(run => <div className="tracker-actions" key={run.id}>
      <span>{run.query ?? 'General discovery'} · {new Date(run.started).toLocaleString()} · {run.status}</span>
      {run.search_id && <button className="secondary-button" onClick={() => showView('results', run)}>View results</button>}
      <button className="secondary-button" onClick={() => showView('new', run)}>View new discoveries</button>
    </div>)}
      {runs.length === 20 && !historyComplete && <div className="tracker-actions">
        <button className="secondary-button" disabled={busy} onClick={() => void action(async () => {
          const older = await api<Run[]>(`/runs?limit=20&offset=${historyOffset}`);
          setOlderRuns(previous => [...previous, ...older]);
          setHistoryOffset(offset => offset + older.length);
          setHistoryComplete(older.length < 20);
        })}>Load older searches</button>
      </div>}
    </details>}
    {!!verificationQueue.length && <details><summary>Company verification queue · {verificationQueue.length} source entries</summary>
      <ul>{verificationQueue.map(company => <li key={`${company.name}:${company.url}`}>
        <strong>{company.name}</strong> · {company.reason} · <Link url={company.url}>Source</Link>
        <button className="inline-action" onClick={() => {
          setImportSource({ name: company.name, url: company.url, excerpt: company.excerpt });
          setShowImport(true);
        }}>Review for import</button>
      </li>)}</ul>
    </details>}
    <details><summary>Search providers and executed queries</summary>
      {providerStatus?.providers.map(provider => <p key={provider.id}>{provider.available ? provider.scope : provider.reason}
        {provider.available && provider.usage && ` · ${provider.usage.day}/${provider.daily_limit} today · ${provider.usage.month}/${provider.monthly_limit} this month`}
        {provider.available && provider.usage?.reason && ` · ${provider.usage.reason}`}</p>)}
      <p>Discovery uses zero external AI calls. Company research has a separate budget.</p>
      {displayedQueries.map(query => <details key={query.id}>
        <summary>{query.query} · {query.provider} · {query.status} · {query.results.length} records</summary>
        <time>{new Date(query.executed).toLocaleString()}</time>
        {query.results.map((result, index) => {
          if ('error' in result) return <p key={index}>{result.error}</p>;
          const key = `${query.id}:${index}`;
          const allowed = result.document_type && !['repository or developer profile', 'community product'].includes(result.document_type)
            && result.excerpt && (!result.companies?.length || !!result.review?.length);
          return <details key={key}>
            <summary>{result.title ?? result.name ?? result.url} · {result.document_type ?? result.kind}
              {result.companies && ` · ${result.companies.length} extracted`}</summary>
            <p><Link url={result.url}>Open source</Link>{result.cache && ` · ${result.cache}`}</p>
            {!!result.companies?.length && <ul>{result.companies.map(company => <li key={company.name}>
              <strong>{company.name}</strong>{company.location && ` · ${company.location}`} · {company.excerpt}
            </li>)}</ul>}
            {!!result.review?.length && <ul>{result.review.map(company => <li key={company.name}>
              <strong>{company.name}</strong> · {company.reason}
              <button className="inline-action" onClick={() => {
                setImportSource({ name: company.name, url: result.url, excerpt: company.excerpt });
                setShowImport(true);
              }}>Review for import</button>
            </li>)}</ul>}
            {!!result.rejected_candidates?.length && <ul>{result.rejected_candidates.map((entry, i) =>
              <li key={i}>{entry.name && `${entry.name} · `}{entry.reason}</li>)}</ul>}
            {!result.document_type && result.excerpt && <p>{result.excerpt}</p>}
            {allowed && <div className="tracker-actions"><button className="secondary-button" disabled={busy} onClick={() => void action(async () => {
              const response = await api<{ suggestions: SuggestedCompany[] }>(`/queries/${query.id}/suggest-companies`, 'POST', { document_index: index });
              setSuggested(previous => ({ ...previous, [key]: response.suggestions }));
            })}>Suggest companies with AI · up to 1 request</button></div>}
            {suggested[key] && (suggested[key].length ? <ul>{suggested[key].map(item => <li key={item.name}>
              <strong>{item.name}</strong> · {item.excerpt}
              <button className="inline-action" onClick={() => { setImportSource(item); setShowImport(true); }}>Review for import</button>
            </li>)}</ul> : <p>No supported excerpts suggested.</p>)}
          </details>;
        })}
      </details>)}
    </details>
    <details><summary>Sources</summary>{sources.map(source => <p key={source.id}>
      <Link url={source.url}>{source.name}</Link>{!source.url && source.name} · {source.type === 'manual' ? 'Manual import' :
        !source.enabled ? 'Disabled' : source.last_success ? `Last success ${new Date(source.last_success).toLocaleString()}` : 'Ready to scan'}
      {source.last_error && ` · ${source.last_error}`}
    </p>)}</details>
    {showImport && <form className="discovery-form" key={importSource?.url ?? 'manual'} onSubmit={(event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const values = Object.fromEntries([...fields].filter(([, value]) => value !== ''));
      void action(async () => {
        await api('/companies/import', 'POST', values); setShowImport(false); setImportSource(undefined); showView('library'); refresh();
      });
    }}>
      <h3>Import a sourced company</h3>
      <label>Company name<input name="name" required maxLength={120} defaultValue={importSource?.name} /></label>
      <label>Source URL<input name="source_url" type="url" required defaultValue={importSource?.url} /></label>
      <label>Supporting source excerpt<textarea name="excerpt" required minLength={10} maxLength={4000} defaultValue={importSource?.excerpt} /></label>
      <label>Company website<input name="website" type="url" /></label>
      <label>Location as published<input name="location" /></label>
      <label>Funding stage as published<input name="stage" /></label>
      <label>Team size as published<input name="size" type="number" min="1" /></label>
      <label>Publication date<input name="published" type="date" /></label>
      <details><summary>Additional sourced details</summary>
        <label>Industry<input name="industry" /></label>
        <label>Remote availability<input name="remote" /></label>
        <label>Company status<input name="company_status" /></label>
        <label>Founded year<input name="founded" type="number" min="1800" max="2100" /></label>
        <label>Publicly listed founder<input name="founder" /></label>
      </details>
      <button className="primary-button" disabled={busy}>Import company</button>
    </form>}
    {showImport && <section className="discovery-form">
      <label>Preview a company CSV or JSON file<input type="file" accept=".csv,.json" onChange={event => {
        const file = event.target.files?.[0];
        setBulk(undefined);
        if (!file) return;
        void action(async () => {
          if (file.size > 250_000) throw new Error('Choose a file under 250 KB.');
          setBulk(await api<ImportPreview>('/companies/import/preview', 'POST', {
            format: file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json', content: await file.text(),
          }));
        });
      }} /></label>
      {bulk && <div><p>{bulk.records.length} valid rows · {bulk.duplicates} repeated rows</p>
        {bulk.errors.map(row => <p key={row.row}>Row {row.row} · check {row.fields.join(', ')}</p>)}
        <ul>{bulk.records.map((item, index) => <li key={index}><Link url={item.source_url}>{item.name}</Link> · {item.excerpt.slice(0, 180)}</li>)}</ul>
        <button className="primary-button" disabled={busy || !bulk.records.length} onClick={() => void action(async () => {
          const result = await api<{ companies: number }>('/companies/import/batch', 'POST', { records: bulk.records });
          setBulk(undefined); setNotice(`${result.companies} company records processed.`); showView('library'); setPage(0); refresh();
        })}>Confirm import</button></div>}
    </section>}
    </>}
    {(view !== 'results' || activeRun?.search_id) && <div className="tracker-filters">
      {(view === 'library' || view === 'watchlist') && <>
        <label>Filter saved companies<input value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} /></label>
        <label>Location<input value={location} onChange={event => { setLocation(event.target.value); setPage(0); }} /></label>
        <label>Funding stage<input value={stage} onChange={event => { setStage(event.target.value); setPage(0); }} /></label>
      </>}
      {view === 'library' && <label>Library filter<select value={libraryFilter} onChange={event => { setLibraryFilter(event.target.value as LibraryFilter); setPage(0); }}>
        <option value="active">Active companies</option><option value="internship">Confirmed internships</option><option value="dismissed">Dismissed</option><option value="review">Identity needs review</option>
      </select></label>}
      <label>Company category<select value={classification} onChange={event => {
        setClassification(event.target.value as CompanyCategory | ''); setPage(0);
      }}><option value="">All company categories</option>
        {COMPANY_CATEGORIES.map(category => <option key={category} value={category}>{category}{currentResult?.category_counts && ` (${currentResult.category_counts[category] ?? 0})`}</option>)}
      </select></label>
      <label>Sort<select value={sort} onChange={event => { setSort(event.target.value); setPage(0); }}>
        {view === 'results' && <>
          <option value="relevance">Query relevance</option><option value="search_priority">Combined search priority</option>
        </>}
        <option value="score">Outreach priority</option><option value="recent">Recently discovered</option><option value="name">Company name</option>
        <option value="technical_fit">Technical fit</option><option value="opportunity_signals">Opportunity signals</option>
        <option value="outreach_suitability">Outreach suitability</option><option value="freshness">Evidence freshness</option>
      </select></label>
      <label><input type="checkbox" checked={researched} onChange={event => { setResearched(event.target.checked); setPage(0); }} /> Researched only</label>
    </div>}
    {currentError && <p role="alert">{currentError}</p>}
    {loading && <p role="status">Loading {VIEWS[view].toLowerCase()}…</p>}
    {!loading && currentResult && <p>{total} {view === 'results' ? 'query matches' : view === 'new' ? 'new records' : 'companies'}</p>}
    {!loading && !currentError && !activeLeads.length && <p className="empty-state">{view === 'results'
      ? !activeRun?.search_id ? 'Search startups or open a previous search.' : activeRun.status === 'failed'
        ? 'Sources failed and no saved companies matched. See scan diagnostics.' : 'No companies matched the query in the available sources.'
      : view === 'new' ? 'No new company records in this scan. Existing companies may be in Results.'
      : 'No companies match these filters.'}</p>}
    {COMPANY_CATEGORIES.map(category => {
      const group = activeLeads.filter(company => (company.category ?? 'Unknown') === category);
      return group.length > 0 && <section aria-label={category} key={category}>
        <h3>{category} · {currentResult?.category_counts?.[category] ?? group.length}</h3>
        {group.map(company => <article className="company-row" key={company.id}>
      <div><h3>{company.name}</h3>
      {company.description && <p className="line-preview">{evidenceText(company.description, 210)}</p>}
      <p className="muted">{[company.location, company.industry || company.domains?.[0],
        company.confirmed_internship ? 'Internship advertised in source' : company.signals?.[0]?.kind,
        company.technical_fit == null ? undefined : `Technical fit ${company.technical_fit}`].filter(Boolean).join(' · ')}</p>
      {company.identity_review && <p className="discovery-warning"><strong>Identity needs review.</strong> {company.identity_review}</p>}
      {company.query_relevance !== undefined && <p className="muted">{company.query_relevance}/100 query relevance · {company.match_type}
        {company.search_rank !== undefined && ` · ${company.search_rank}/100 combined search priority`}</p>}
      </div>
      <div className="company-row-actions">
        <button className="secondary-button" disabled={busy} onClick={() => void showDetail(company)}>View company</button>
        <button className="secondary-button" disabled={busy} onClick={() => void showDetail(company, 'Contacts')}>Find people and emails</button>
        <button className="secondary-button" disabled={busy} onClick={() => void showDetail(company, 'Research')}>Research company</button>
        <button className="secondary-button" disabled={busy} aria-pressed={company.watchlist} onClick={() => void mark(company, 'watchlist', !company.watchlist)}>{company.watchlist ? 'Watchlisted' : 'Bookmark'}</button>
        <button className="primary-button" onClick={() => onTrack(startupDraft(company))}>Track application</button>
        <ComposeEmailButton context={{ company: company.name, companyId: company.id, startupId: company.id, advertised: Boolean(company.confirmed_internship), purpose: company.confirmed_internship ? 'Advertised internship' : 'Speculative outreach' }} />
      <details className="row-more"><summary aria-label={`More actions for ${company.name}`}>More</summary>
      {company.matching_evidence?.slice(0, 1).map(evidence => <p className="discovery-match" key={evidence.url}>
        {evidenceText(evidence.excerpt)} · <Link url={evidence.url}>Match evidence</Link> · {evidence.cache}
        {evidence.retrieved && ` · ${new Date(evidence.retrieved).toLocaleDateString()}`}
      </p>)}
      <div className="tracker-actions">
        <Link url={company.website}>Website</Link><Link url={company.source_url}>View source</Link>
        <button className="secondary-button" disabled={busy} onClick={() => void mark(company, 'dismiss', !company.dismissed)}>{company.dismissed ? 'Restore' : 'Dismiss'}</button>

      </div>
      </details></div>
    </article>)}
      </section>;
    })}
    <Pagination page={page} total={total} size={PAGE} onChange={setPage} />
    {detail && <PanelDialog titleId="company-detail-title" onDismiss={closeDetail}>
      <section className="modal">
      <div className="dialog-heading">
        <h2 id="company-detail-title">{detail.name}</h2>
        <div className="topbar-actions">
          {window.location.pathname !== '/workspace.html' && <button className="text-button"
            onClick={() => void action(async () => {
              if (notes !== (detail.notes ?? '')) {
                setDetail(await api<Company>(`/companies/${detail.id}/notes`, 'PUT', { notes }));
              }
              await openWorkspace({ page: 'Discover', company: detail.id, companyTab: section });
            })}>Open in workspace</button>}
          <button className="icon-button" aria-label="Close company details" onClick={closeDetail}>×</button>
        </div>
      </div>
      {detail.identity_review && <p className="discovery-warning"><strong>Identity needs review.</strong> {detail.identity_review}</p>}
      {detail.description && <p className="line-preview">{evidenceText(detail.description)}</p>}
      <p className="muted">{[detail.location, detail.confirmed_internship ? 'Internship advertised in source' : undefined].filter(Boolean).join(' · ')}</p>
      <div className="tracker-actions">
        <Link url={detail.website}>Company website</Link>
        <button className="secondary-button" disabled={busy} onClick={() => void mark(detail, 'watchlist', !detail.watchlist)}>{detail.watchlist ? 'Watchlisted' : 'Watchlist'}</button>
        <button className="secondary-button" onClick={() => { onTrack(startupDraft(detail)); closeDetail(); }}>Track outreach</button>
      </div>
      <div className="tracker-actions">
        <button className="primary-button" onClick={() => void showDetail(detail, 'Contacts')}>Find people and emails</button>
        <button className="secondary-button" onClick={() => void showDetail(detail, 'Research')}>Research company</button>
        <ComposeEmailButton context={{ company: detail.name, companyId: detail.id, startupId: detail.id }} />
        <button className="secondary-button" onClick={() => onTrack(startupDraft(detail))}>Track application</button>
      </div>
      <Tabs label="Company detail sections" values={COMPANY_TABS} selected={section}
        onChange={tab => { setLocalCompanyTab(tab); onCompanyNavigate?.(detail.id, tab); }}>
      {section === 'Overview' && <>
      <label>Company category<select value={detail.category_override ?? ''} disabled={busy} onChange={event => {
        const category = event.target.value || null;
        void action(async () => {
          setDetail(await api<Company>(`/companies/${detail.id}/category`, 'PUT', { category }));
          refresh();
        });
      }}><option value="">Use evidence · {detail.category || 'Unknown'}</option>
        {COMPANY_CATEGORIES.map(category => <option key={category}>{category}</option>)}
      </select></label>
      {detail.category_reason && <p>{detail.category_reason} <Link url={detail.category_source}>Classification source</Link></p>}
      <Contribution key={detail.id} companyId={detail.id} onResearch={() => {
        setLocalCompanyTab('Research'); onCompanyNavigate?.(detail.id, 'Research');
      }} />
      <p>{[detail.industry, detail.location, detail.remote, detail.stage, detail.size && `${detail.size} people`, ...detail.domains ?? []].filter(Boolean).join(' · ')}</p>
      {(detail.company_status || detail.founded || detail.founder) && <p>{[
        detail.company_status, detail.founded && `Founded ${detail.founded}`, detail.founder && `Source lists founder ${detail.founder}`,
      ].filter(Boolean).join(' · ')}</p>}
      <details><summary>Employer job board</summary>
        <p>{detail.board_hiring?.status || 'No verified vacancy'}</p>
        {detail.board_hiring && <p><Link url={detail.board_hiring.board_url}>Public job board</Link>
          {detail.board_hiring.last_refresh && ` · Checked ${new Date(detail.board_hiring.last_refresh).toLocaleString()}`}</p>}
        <ul>{detail.board_hiring?.jobs.slice(0, 6).map(job => <li key={job.url}><Link url={job.url}>{job.title}</Link> · {job.kind}</li>)}</ul>
        {!!detail.board_hiring?.historical.length && <p className="muted">{detail.board_hiring.historical.length} historical postings retained.</p>}
        <form key={detail.id} className="discovery-form" onSubmit={event => {
          event.preventDefault();
          const url = String(new FormData(event.currentTarget).get('board'));
          void action(async () => {
            setDetail(await api<Company>(`/companies/${detail.id}/job-board`, 'PUT', { url }));
            setNotice('Board saved. Enable its source in Settings to include it in discovery scans.');
          });
        }}>
          <label>Employer-confirmed Greenhouse, Lever, or Ashby board URL
            <input name="board" required type="url" defaultValue={detail.board_hiring?.board_url} />
          </label>
          <button type="submit" className="secondary-button" disabled={busy}>Save public job board</button>
        </form>
      </details>
      <details><summary>Investor, accelerator and parent relationships</summary>
        {detail.relationships?.map(item => <p key={JSON.stringify([item.kind, item.name, item.source_url])}>
          {item.kind} · {item.name} · <Link url={item.source_url}>Relationship source</Link><br />{item.excerpt}
        </p>)}
        <form key={detail.id} className="discovery-form" onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void action(async () => setDetail(await api<Company>(`/companies/${detail.id}/relationships`, 'PUT', Object.fromEntries(form))));
        }}>
          <label>Relationship<select name="kind"><option>Investor</option><option>Accelerator</option><option>Parent organization</option></select></label>
          <label>Organization<input name="name" required maxLength={140} /></label>
          <label>Public citation<input name="source_url" type="url" required maxLength={1000} /></label>
          <label>Supporting fact<textarea name="excerpt" rows={2} required minLength={10} maxLength={500} /></label>
          <button type="submit" className="secondary-button" disabled={busy}>Save relationship</button>
        </form>
      </details>
      <p>Missing information · {detail.missing.join(', ') || 'None of the tracked fields'}</p>
      <div className="tracker-actions"><Link url={detail.website}>Company website</Link><Link url={detail.source_url}>Latest source</Link></div>
      <p>Sources · {detail.sources.join(', ')}</p>
      <p>Technical fit {detail.technical_fit ?? 'unknown'} · Opportunity signals {detail.opportunity_signals ?? 'unknown'} · Outreach suitability {detail.outreach_suitability ?? 'unknown'} · {detail.matching_method}</p>
      <details><summary>Signal timeline</summary>
      {[...detail.signals].sort((a, b) => (b.published ?? '').localeCompare(a.published ?? '')).map(signal => <div key={signal.id}>
        <p>{signal.kind} · {signal.published?.slice(0, 10) ?? 'Undated'} · {signal.freshness}</p>
        <blockquote>{signal.excerpt}</blockquote><Link url={signal.url}>Signal source</Link>
      </div>)}</details>
      <details><summary>Supporting evidence</summary>{dedupeEvidence(detail.evidence ?? []).map(item => <div key={item.id}>
        <p>{item.field}</p><blockquote>{item.excerpt}</blockquote><Link url={item.url}>Evidence source</Link>
      </div>)}</details>
      <details><summary>Personal notes</summary>
      <label>Personal notes<textarea value={notes} maxLength={6000} onChange={event => setNotes(event.target.value)} /></label>
      {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
      <div className="tracker-actions">
        <button className="primary-button" disabled={busy} onClick={() => void action(async () => {
          setDetail(await api(`/companies/${detail.id}/notes`, 'PUT', { notes })); setNotice('Notes saved.');
        })}>Save notes</button>
        
      </div></details>
      </>}
      {section === 'Research' && <CompanyResearch key={detail.id} companyId={detail.id} onComplete={refresh} />}
      {section === 'Contacts' && <ContactIntelligence initiallyOpen key={`contacts-${detail.id}`}
        draft={{ ...startupDraft(detail), startupId: detail.id }} records={records}
        onTrack={application => { closeDetail(); onTrack(application); }} />}
      {section === 'Outreach' && <CompanyOutreach company={detail} records={tracked(records, detail)} />}
      </Tabs>
    </section></PanelDialog>}
  </section>;
}

function CompanyOutreach({ company, records }: { company: Company; records: Application[] }) {
  const openComposer = useComposer();
  const [drafts, setDrafts] = useState<OutreachDraft[]>([]);
  const [mail, setMail] = useState<GmailMessage[]>([]);
  useEffect(() => {
    let active = true;
    const refresh = () => void outreachDrafts.list().then(items => {
      if (active) setDrafts(items.filter(item => item.companyId === company.id || item.startupId === company.id));
    }).catch(() => undefined);
    refresh();
    const storage = (changes: Record<string, unknown>) => { if (changes.internradar_outreach_drafts) refresh(); };
    browser.storage.onChanged.addListener(storage);
    void gmailMessages('all', 30).then(result => {
      if (active) setMail(result.items.filter(item => records.some(record => record.id === item.application_id)).slice(0, 5));
    }).catch(() => undefined);
    return () => { active = false; browser.storage.onChanged.removeListener(storage); };
  }, [company.id]);
  const [application, setApplication] = useState('');
  const record = records.find(item => item.id === application);
  const [contactIndex, setContactIndex] = useState('');
  const contact = contactIndex ? record?.contacts[Number(contactIndex) - 1] : undefined;
  const context = { company: company.name, companyId: company.id, startupId: company.id, role: record?.role,
    applicationId: record?.id, opportunityId: record?.opportunityId, contact: contact?.name, contactRole: contact?.title,
    recipients: contact?.email ? [contact.email] : record?.emails,
    applicationConfirmed: Boolean(record?.submittedDate || record?.status === 'Applied'), applicationPlatform: record?.source };
  return <section>
    <label>Tracked application<select value={application} onChange={event => { setApplication(event.target.value); setContactIndex(''); }}>
      <option value="">No application selected</option>{records.map(item => <option key={item.id} value={item.id}>{item.role || 'Role unspecified'} · {item.status}</option>)}
    </select></label>
    {!!record?.contacts.length && <label>Contact<select value={contactIndex} onChange={event => setContactIndex(event.target.value)}>
      <option value="">Choose a contact</option>{record.contacts.map((item, index) => <option key={index} value={index + 1}>{item.name ?? item.email ?? item.title ?? 'Contact'}</option>)}
    </select></label>}
    <div className="tracker-actions">
      <button className="primary-button" onClick={() => openComposer({ ...context, purpose: context.applicationConfirmed
        ? 'Follow-up introduction after applying' : 'Speculative outreach' })}>Compose email</button>
      <button className="secondary-button" onClick={() => openComposer(context, true)}>Open saved drafts</button>
    </div>
    <h3>Saved drafts</h3>
    {drafts.length ? <ul>{drafts.map(item => <li key={item.id}>{item.subject || 'Untitled draft'}</li>)}</ul> : <p className="muted">No saved drafts for this company.</p>}
    <h3>Recent correspondence</h3>
    {mail.length ? <ul>{mail.map(item => <li key={item.id}>{item.subject || 'Message'} · {item.classification}</li>)}</ul> : <p className="muted">No recent linked correspondence.</p>}
  </section>;
}

interface ManagedSource {
  id: string; name: string; available: boolean; enabled: boolean; last_success?: string; last_error?: string;
  diagnostics: { status?: string; candidates?: number; retrieved?: number | string; accepted?: number; rejected?: number;
    duplicates?: number; new_companies?: number; cache_hits?: number; cache?: string; error?: string };
  contributions: number; credits?: number; boards?: number | null; policy_url?: string;
}

function SourceManagement() {
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<ManagedSource[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<ManagedSource[]>('/source-management', 'GET', undefined, controller.signal)
      .then(setSources).catch(() => { if (!controller.signal.aborted) setError('Source status is unavailable.'); });
    return () => controller.abort();
  }, [open]);

  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Discovery sources</summary>
    {error && <p role="alert">{error}</p>}
    {sources.map(source => <div key={source.id} className="company-row">
      <div>
        <label><input type="checkbox" checked={source.enabled} disabled={saving} onChange={event => {
          setSaving(true); setError('');
          void api<ManagedSource[]>(`/source-management/${source.id}`, 'PUT', { enabled: event.target.checked })
            .then(setSources).catch(() => setError('Could not save the source setting.')).finally(() => setSaving(false));
        }} /> {source.name}</label>
        <p>{source.available ? source.diagnostics.status || 'Awaiting refresh' : 'Provider unavailable'}
          {source.last_success && ` · Last refreshed ${new Date(source.last_success).toLocaleString()}`}
          {source.boards != null && ` · ${source.boards} linked employer boards`}
        </p>
        <details><summary>Retrieval diagnostics</summary>
          <dl>{[
            ['Candidates retrieved', source.diagnostics.candidates || (typeof source.diagnostics.retrieved === 'number' ? source.diagnostics.retrieved : undefined)],
            ['New companies', source.diagnostics.new_companies], ['Accepted candidates', source.diagnostics.accepted],
            ['Rejected candidates', source.diagnostics.rejected], ['Duplicate candidates', source.diagnostics.duplicates],
            ['Radar contributions across recent shortlists', source.contributions],
            ['Cache hits', source.diagnostics.cache_hits ?? (source.diagnostics.cache === 'cached' ? 1 : undefined)], ['External search credits', source.credits],
          ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? 'Unrecorded'}</dd></div>)}</dl>
          {(source.last_error || source.diagnostics.error) && <p>{source.last_error || source.diagnostics.error}</p>}
          <Link url={source.policy_url}>Access documentation</Link>
        </details>
      </div>
    </div>)}
  </details>;
}

export function DiscoverySettings() {
  const [preferences, setPreferences] = useState<Preferences>();
  const [providers, setProviders] = useState<{ id: string; available: boolean; scope: string; reason?: string; daily_limit?: number; monthly_limit?: number }[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void Promise.all([api<Preferences>('/preferences', 'GET', undefined, signal),
      api<{ providers: typeof providers }>('/search/status', 'GET', undefined, signal)]).then(([prefs, status]) => {
      if (!controller.signal.aborted) { setPreferences(prefs); setProviders(status.providers); }
    }).catch(() => { if (!controller.signal.aborted) setError('Discovery settings are unavailable.'); });
    return () => controller.abort();
  }, []);
  return <>
    <SourceManagement />
    <details><summary>Search providers</summary>{providers.map(provider => <p key={provider.id}>
      <strong>{provider.id}</strong> · {provider.available ? provider.scope : provider.reason || 'Unavailable'}
      {provider.daily_limit !== undefined && ` · ${provider.daily_limit} daily / ${provider.monthly_limit} monthly`}
    </p>)}</details>
    <details><summary>Discovery preferences</summary>
      {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
      {preferences && <PreferencesForm value={preferences} disabled={busy} save={async next => {
        setBusy(true); setError(''); setNotice('');
        try { setPreferences(await api('/preferences', 'PUT', next)); setNotice('Preferences saved.'); }
        catch (caught) { setError(caught instanceof Error ? caught.message : 'Preferences were not saved.'); }
        finally { setBusy(false); }
      }} />}
    </details>
  </>;
}

function evidenceText(excerpt: string, limit = Infinity) {
  const content = excerpt.startsWith('|') ? excerpt.split('|').map(part => part.trim()).filter(Boolean).join(' · ') : excerpt;
  return content.length > limit ? content.slice(0, limit).replace(/\s+\S*$/, '') + '…' : content;
}

function intentText(fields: Record<string, unknown>) {
  return Object.entries(fields).map(([key, value]) => {
    const display = key === 'location' && value && typeof value === 'object' && 'name' in value
      ? value.name : Array.isArray(value) ? value.join(', ') : value === true ? 'yes' : value;
    return `${key.replaceAll('_', ' ')} ${String(display)}`;
  }).join(' · ') || 'None specified';
}

function dedupeEvidence(evidence: NonNullable<Company['evidence']>) {
  const unique = new Map<string, NonNullable<Company['evidence']>[number]>();
  for (const item of evidence) {
    const key = JSON.stringify([item.url, item.excerpt.replace(/\s+/g, ' ').trim()]);
    const previous = unique.get(key);
    unique.set(key, previous ? { ...previous, field: [...new Set([...previous.field.split(' · '), item.field])].join(' · ') } : item);
  }
  return [...unique.values()];
}

function PreferencesForm({ value, disabled, save }: { value: Preferences; disabled: boolean; save: (value: Preferences) => Promise<void> }) {
  return <form className="discovery-form" key={JSON.stringify(value)} onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next = { ...value };
    for (const key of ['locations', 'interests', 'stages', 'opportunities'] as const) next[key] =
      String(form.get(key) ?? '').split(',').map(item => item.trim()).filter(Boolean);
    for (const key of ['max_team_size', 'interval_hours', 'max_companies', 'max_sources', 'max_documents', 'concurrency', 'timeout_seconds', 'max_bytes',
      'search_budget', 'web_daily_budget', 'web_monthly_budget', 'candidates_per_query', 'catalog_max_bytes', 'cache_hours'] as const) next[key] = Number(form.get(key));
    next.mode = String(form.get('mode')) as Mode;
    next.channels = CHANNELS.filter(channel => form.has(`channel-${channel}`));
    for (const key of ['scheduled', 'prioritize_lesser_known', 'exclude_dismissed', 'avoid_contacted'] as const) next[key] = form.has(key);
    next.weights = Object.fromEntries(Object.keys(value.weights).map(key => [key, Number(form.get(key))]));
    void save(next);
  }}>
    {([['interests', 'Technical interests'], ['locations', 'Preferred locations'], ['stages', 'Funding stages'], ['opportunities', 'Preferred opportunities']] as const)
      .map(([key, label]) => <label key={key}>{label}<input name={key} defaultValue={value[key].join(', ')} /></label>)}
    <div className="tracker-filters">
      <label>Default mode<select name="mode" defaultValue={value.mode}><option value="quick">Quick</option>
        <option value="balanced">Balanced</option><option value="deep">Deep</option></select></label>
      {([['max_team_size', 'Preferred maximum team size', 1, 10000], ['interval_hours', 'Scan interval in hours', 1, 168],
        ['max_companies', 'Companies per scan', 1, 40], ['max_documents', 'Source items per scan', 1, 50],
        ['max_sources', 'Channels per scan', 1, 5], ['search_budget', 'Queries per provider per scan', 0, 12],
        ['web_daily_budget', 'Tavily daily request cap', 0, 100], ['web_monthly_budget', 'Tavily monthly request cap', 0, 1000],
        ['candidates_per_query', 'Candidates per search query', 1, 20],
        ['catalog_max_bytes', 'Catalog and RSS byte cap', 100000, 8000000], ['cache_hours', 'Cache hours', 1, 72],
        ['concurrency', 'Concurrent requests', 1, 4], ['timeout_seconds', 'Request timeout seconds', 2, 15],
        ['max_bytes', 'Maximum response bytes', 4096, 512000]] as const)
        .map(([key, label, min, max]) => <label key={key}>{label}<input type="number" name={key} min={min} max={max} required defaultValue={value[key]} /></label>)}
      {Object.entries(value.weights).map(([key, weight]) => <label key={key}>{SCORE_LABELS[key]} weight<input name={key} type="number" min="0" max="100" required defaultValue={weight} /></label>)}
    </div>
    {CHANNELS.map(channel => <label key={channel}><input type="checkbox" name={`channel-${channel}`} defaultChecked={value.channels.includes(channel)} /> Default {channel} channel</label>)}
    {([['scheduled', 'Enable local scheduled scans'], ['prioritize_lesser_known', 'Prefer lesser-known companies'],
      ['exclude_dismissed', 'Hide dismissed companies'], ['avoid_contacted', 'Hide contacted companies until a new dated signal appears']] as const)
      .map(([key, label]) => <label key={key}><input type="checkbox" name={key} defaultChecked={value[key]} /> {label}</label>)}
    <p>Scheduled scans require the backend and computer to stay running. Scans use zero external AI calls.</p>
    <button className="primary-button" disabled={disabled}>Save preferences</button>
  </form>;
}

export interface DiscoverLinkedInContext {
  postText?: string;
  postUrl?: string;
  author?: string;
  publishedAt?: string;
  signalCategory?: string;
  evidence?: string[];
}
