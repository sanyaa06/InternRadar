import { useEffect, useRef, useState } from 'react';
import type { Application, ApplicationDraft } from '@/src/types/application';
import { openWorkspace, type CompanyTab } from '@/src/ui/navigation';
import { radarApi, syncRadarTracker, type CompanyCategory } from '@/src/intelligence/companyRadar';
import { Contribution, EvidenceLink } from './Contribution';
import { ComposeEmailButton } from './OutreachComposer';
import { startupDraft } from './Discover';

type RadarProvider = 'gemini' | 'groq';
const providerLabels = { gemini: 'Gemini', groq: 'Groq' };
type DiscoveryMode = 'eco' | 'smart' | 'deep';
const modeLabel = { eco: 'Eco', smart: 'AI Discovery (Gemini + Groq)', deep: 'Deep Research' };

interface RadarSettings {
  enabled: boolean; time: string; timezone: string; startup_only: boolean; tavily_cap: number;
  cooldown_days: number; diversity_weight: number; mode: Exclude<DiscoveryMode, 'deep'>;
  reverse_provider_roles?: boolean;
  ai_provider: 'auto' | 'groq' | 'gemini'; ai_requests: number; ai_tokens: number; required_location: boolean; required_work_mode?: boolean; strict_startup_categories?: boolean;
}
interface AgentDiagnostics {
  valid_evaluations?: number; deterministic_evaluations?: number; rejected_evaluations?: number;
  stage_fallbacks?: Record<string, string>; evaluation_rejection_reasons?: Record<string, number>;
  execution?: string; product_leads?: number; new_recommendations?: number; overlap?: number; maturity_distribution?: Record<string, number>;
  graph_version?: string; mode?: DiscoveryMode; requested_mode?: DiscoveryMode; fallback?: string;
  themes?: string[]; stages?: Record<string, number>; planned_queries?: string[]; executed_queries?: string[];
  verified?: number; candidates?: number; new_companies?: number; duplicates?: number; rejected?: Record<string, number>;
  retrieved_candidates?: number; known_candidates?: number; invalid_candidates?: number; previous_recommendations_excluded?: number;
  shortlist_preserved?: boolean; limitation?: string; source_diversity?: number; grounding_requests?: number;
  cache_hits?: number; retrieval_rounds?: number; recovered?: boolean; termination?: string;
  provider_attempts?: { provider?: string; model?: string; error?: string; message?: string; http_status?: number; response_format?: string; finish_reason?: string; truncated?: boolean; stage?: string; status?: string; reserved_tokens?: number; accounted_tokens?: number; released_tokens?: number; uncertain?: boolean; tokens?: { input?: number; output?: number; reasoning?: number } }[];
}
interface Recommendation {
  id: string; name: string; description: string; website?: string; source_url: string; location?: string;
  category: CompanyCategory; domains?: string[]; industry?: string; first_seen: string;
  hiring?: { status: string; board_url: string };
  maturity?: 'early' | 'growing' | 'mature' | 'unknown'; remote?: string; recommendation_type?: 'strong' | 'adjacent' | 'exploratory';
  novelty?: string; reason: string; assessment?: string; watchlist: boolean; confirmed_internship: boolean;
  signal?: { kind: string; url: string; excerpt: string };
}
interface Allowance { used: number; limit: number; remaining: number; reset_at: string }
interface AIAllowances { attempts: Allowance; tokens: Allowance }
interface RadarState {
  ai_allowances?: AIAllowances & { scheduled: Allowance; manual: Allowance };
  manual_ai_estimate?: { max_attempts: number; max_tokens: number; warnings: string[]; providers?: RadarProvider[] };
  engine?: 'legacy' | 'langgraph'; agent?: { id: string; status: string; mode: DiscoveryMode; cancelled: boolean; diagnostics: AgentDiagnostics } | null;
  emerging_products?: { id: string; name: string; description: string; source_url: string; entity_type: string }[];
  search_usage?: { automatic: number; manual: number }; automatic_search_remaining?: number;
  search_remaining?: number; previous_shortlists?: { generated: string; recommendations: Recommendation[] }[];
  usage?: { ai_requests: number; ai_tokens: number; reported_tokens: number; reserved_tokens?: number;
    released_tokens?: number; uncertain_tokens?: number; uncertain_attempts?: number;
    origins?: { scheduled?: number; manual?: number; unclassified?: number };
    tokens_by_origin?: { scheduled?: number; manual?: number; unclassified?: number } };
  provider_consent?: Record<RadarProvider, boolean>;
  provider_status?: Record<RadarProvider, { model?: string; allowances?: AIAllowances; remaining_requests: number; remaining_tokens: number; cooldown_until?: string }>;
  career_excerpt?: string; excerpt_hash?: string; consent_current?: boolean;
  day: string; last_generated?: string | null; settings: RadarSettings; next_run: string | null;
  shortlist: { status: string; generated: string | null; tavily_credits: number; recommendations: Recommendation[] } | null;
}
export function DailyRadarSummary() {
  const [expanded, setExpanded] = useState(false);
  const [summary, setSummary] = useState<{ count: number; running: boolean }>();
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void radarApi<{ count: number; running: boolean }>('/daily-radar/summary')
      .then(value => { if (active) setSummary(value); }).catch(() => undefined);
    return () => { active = false; };
  }, [expanded]);
  return <section aria-label="Daily Radar summary"><details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Today’s Daily Radar</summary>
    <p>{summary ? `${summary.count} saved recommendations${summary.running ? ' · Run in progress' : ''}` : 'View the saved shortlist in the workspace.'}</p>
    </details>
    <button className="text-button" onClick={() => void openWorkspace({ page: 'Today' })}>Open Daily Radar</button>
  </section>;
}

export function DailyRadar({ records, onOpen, onTrack, onEditProfile }: {
  onEditProfile?: () => void;
  records: Application[]; onOpen: (id: string, section?: CompanyTab) => void; onTrack: (application: ApplicationDraft) => void;
}) {
  const [state, setState] = useState<RadarState>();
  const [settings, setSettings] = useState<RadarSettings>();
  const [mode, setMode] = useState<DiscoveryMode>();
  const [consentOpen, setConsentOpen] = useState(false);
  const actionGeneration = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = state?.agent?.status === 'running' || state?.shortlist?.status === 'running';
  const paused = state?.agent?.status === 'paused';
  const diagnostic = state?.agent?.diagnostics;
  const selectedMode = mode ?? state?.settings.mode ?? 'eco';
  const wantsAI = selectedMode !== 'eco';
  const consent = state?.provider_consent ?? { gemini: !!state?.consent_current, groq: false };
  const missingConsent = (['gemini', 'groq'] as const).filter(provider => !consent[provider]);
  const manualAI = state?.manual_ai_estimate;
  const aiBlocks = manualAI?.max_attempts === 0 ? manualAI.warnings : [];
  const eligibleProviders = manualAI?.providers ?? (['gemini', 'groq'] as const).filter(provider => consent[provider]);
  const soloProvider = eligibleProviders.length === 1 ? eligibleProviders[0] : undefined;
  const aiBlocked = state?.engine === 'langgraph' && wantsAI && (!eligibleProviders.length || aiBlocks.length > 0);
  const providerPurposes = state?.settings.reverse_provider_roles
    ? { gemini: 'batch evaluation', groq: 'discovery planning' }
    : { gemini: 'discovery planning', groq: 'batch evaluation' };
  const preserved = !running && !paused && (!!diagnostic?.shortlist_preserved || state?.shortlist?.status === "unchanged");
  const manualEstimate = state?.search_remaining ?? 0;
  useEffect(() => {
    let active = true;
    const load = () => {
      const generation = actionGeneration.current;
      void radarApi<RadarState>('/daily-radar').then(value => {
        if (!value?.settings) throw new Error("Invalid Daily Radar response");
        if (active && generation === actionGeneration.current) {
          setState(value);
          setSettings(previous => previous ?? value.settings);
        }
      }).catch(() => { if (active && generation === actionGeneration.current) setError('Daily Radar needs the local backend.'); });
    };
    load();
    const timer = window.setInterval(load, running ? 1500 : 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [running]);
  async function action(work: () => Promise<RadarState>) {
    actionGeneration.current += 1;
    setBusy(true); setError('');
    try { setState(await work()); }
    catch (problem) { setError((problem as Error).message); }
    finally { actionGeneration.current += 1; setBusy(false); }
  }
  const run = (operation: "generate" | "refresh" | "discover", repeat = false, executionMode = selectedMode) => action(async () => {
    await syncRadarTracker(records);
    const actualMode = operation === 'refresh' ? 'eco' : executionMode;
    return radarApi<RadarState>(`/daily-radar?action=${operation}&repeat=${repeat}&mode=${actualMode}&max_credits=${manualEstimate}&require_ai_consent=${actualMode !== 'eco'}`, 'POST');
  });
  const mark = (row: Recommendation, field: 'watchlist' | 'dismiss') => action(async () => {
    await radarApi(`/companies/${row.id}/${field}`, 'POST', { enabled: true });
    return radarApi<RadarState>('/daily-radar');
  });
  const rows = state?.shortlist?.recommendations ?? [];
  const companyIds = new Set(rows.map(row => row.id));
  const products = (state?.emerging_products ?? []).filter(product =>
    !companyIds.has(product.id) && ['emerging product', 'independent developer project', 'open-source project'].includes(product.entity_type));
  const resetLabel = (value: string) => {
    const time = new Date(value);
    return `${time.toLocaleString()} local (${time.toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
  };
  const drawAllowance = (label: string, budget: Allowance) =>
    <p>{label} · {budget.remaining} remaining · {budget.used} of {budget.limit} accounted · Resets {resetLabel(budget.reset_at)}</p>;
  return <section aria-label="Daily Radar">
    <div className="section-heading"><h2>Daily Radar</h2>{state?.shortlist && <span>{rows.length} of 10 recommendations · {state.day}</span>}</div>
    <div className="tracker-actions">
      {state?.engine === 'langgraph' && <label>Run mode<select value={selectedMode}
        disabled={running || paused} onChange={event => setMode(event.target.value as DiscoveryMode)}>
        {Object.entries(modeLabel).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>}
    <button className="primary-button" disabled={!state || busy || running || paused || state.search_remaining === 0 || aiBlocked}
      onClick={() => void run('discover')}>{wantsAI && soloProvider ? `Continue with ${providerLabels[soloProvider]} only` : 'Discover new startups'}</button>
    <button className="secondary-button" disabled={!state || busy || running || paused} onClick={() => void run('refresh')}>
      Explore more from my library
    </button>
    {state?.agent?.status === 'running' && <button className="secondary-button" disabled={busy || state.agent.cancelled}
      onClick={() => void action(() => radarApi('/daily-radar/cancel', 'POST'))}>{state.agent.cancelled ? 'Pausing…' : 'Pause run'}</button>}
    {paused && <button className="secondary-button" disabled={busy}
      onClick={() => void action(() => radarApi('/daily-radar/resume', 'POST'))}>Resume run</button>}
    </div>
    {!!missingConsent.length && wantsAI && <p>Career excerpt approval required for {missingConsent.map(provider => providerLabels[provider]).join(' and ')}.</p>}
    {!!manualEstimate && <p>{state?.shortlist ? 'Discover new startups' : 'Manual generation or discovery'} uses up to {manualEstimate} Tavily {manualEstimate === 1 ? 'credit' : 'credits'} from your global allowance.</p>}
    {state?.engine === 'langgraph' && wantsAI && manualAI && <p>
      Estimated manual maximum · {manualAI.max_attempts} AI {manualAI.max_attempts === 1 ? 'attempt' : 'attempts'} and up to {manualAI.max_tokens.toLocaleString()} reserved tokens.
    </p>}
    {!!manualAI?.max_attempts && wantsAI && manualAI.warnings.map(reason => <p key={reason}>{reason}</p>)}
    {aiBlocked && state && !running && !paused && <section aria-label="AI discovery readiness">
      <p role="status">AI Discovery is blocked. You can continue in Eco with local planning and ranking.</p>
      {aiBlocks.map(reason => <p key={reason}>{reason}</p>)}
      <button className="secondary-button" disabled={busy}
        onClick={() => void run(manualEstimate ? 'discover' : 'refresh', false, 'eco')}>Continue in Eco</button>
      {!state.career_excerpt && <button className="secondary-button"
        onClick={onEditProfile ?? (() => { void openWorkspace({ page: 'My profile' }); })}>Edit career profile</button>}
    </section>}
    {preserved && <p role="status">No additional eligible companies were found. Your existing recommendations are still shown below.</p>}
    {state?.search_remaining === 0 && <p>No fresh search credits are available with the current provider and budget. You can explore the saved library.</p>}
    {!!state?.previous_shortlists?.length && <details><summary>Previous shortlists today</summary>
      {state.previous_shortlists.map(snapshot => <section key={snapshot.generated}>
        <h3>{new Date(snapshot.generated).toLocaleTimeString()}</h3>
        <p>{snapshot.recommendations.map(item => item.name).join(' · ') || 'No recommendations'}</p>
      </section>)}
      <button className="secondary-button" disabled={busy || running || paused} onClick={() => void run('refresh', true)}>Include previously recommended companies</button>
    </details>}
    {error && <p role="alert">{error}</p>}
    {running && <p role="status">Generating today’s shortlist… {Object.keys(diagnostic?.stages ?? {}).at(-1)?.replaceAll('_', ' ')}</p>}
    {paused && <p role="status">Run paused. Available recommendations are saved.</p>}
    {diagnostic?.mode && <p>Last run selected {modeLabel[diagnostic.requested_mode ?? diagnostic.mode]} · Executed in {diagnostic.execution || modeLabel[diagnostic.mode]} · {state?.usage?.ai_requests ?? 0} AI attempts today
      {state?.usage?.reported_tokens ? ` · ${state.usage.reported_tokens} reported AI tokens` : ''}</p>}
    {diagnostic?.limitation && !running && !preserved && <p>{diagnostic.limitation}</p>}
    {diagnostic?.stage_fallbacks && Object.entries(diagnostic.stage_fallbacks).map(([stage, reason]) =>
      <p key={stage}>{stage === 'plan' ? 'Planning' : 'Evaluation'} · {reason}</p>)}
    {diagnostic?.fallback && !Object.keys(diagnostic.stage_fallbacks ?? {}).length && <p>{diagnostic.fallback}. Results use available evidence and local ranking.</p>}
    {state?.shortlist && <p>{diagnostic?.new_companies ?? 0} newly discovered companies in the last run</p>}
    <details className="radar-settings"><summary>Daily Radar settings and diagnostics</summary>
    {!!diagnostic?.themes?.length && <details><summary>Discovery themes</summary><p>{diagnostic.themes.join(' · ')}</p></details>}
    {state?.agent && <details><summary>Discovery diagnostics</summary>
      <p>Run {state.agent.id} · {diagnostic?.graph_version} · {diagnostic?.termination ?? state.agent.status}</p>
      {!!diagnostic?.planned_queries?.length && <p>Planned queries · {diagnostic.planned_queries.join(' · ')}</p>}
      {!!diagnostic?.executed_queries?.length && <p>Executed queries · {diagnostic.executed_queries.join(' · ')}</p>}
      <p>{diagnostic?.retrieved_candidates ?? 0} retrieved · {diagnostic?.known_candidates ?? 0} previously known · {diagnostic?.invalid_candidates ?? 0} invalid candidates · {diagnostic?.previous_recommendations_excluded ?? 0} previous recommendations excluded · {diagnostic?.verified ?? 0} verified · {diagnostic?.candidates ?? 0} shortlisted for ranking · {diagnostic?.new_companies ?? 0} new companies · {diagnostic?.duplicates ?? 0} duplicates · {diagnostic?.cache_hits ?? 0} cache hits</p>
      <p>{diagnostic?.product_leads ?? 0} product leads · {diagnostic?.new_recommendations ?? 0} newly discovered recommendations · {diagnostic?.overlap ?? 0} previously shown</p>
      {Object.entries(diagnostic?.maturity_distribution ?? {}).map(([kind, count]) => <p key={kind}>{kind} maturity · {count}</p>)}
      <p>{diagnostic?.source_diversity ?? 0} primary sources in the shortlist · {diagnostic?.grounding_requests ?? 0} Google Search grounding requests</p>
      {Object.entries(diagnostic?.rejected ?? {}).map(([reason, amount]) => <p key={reason}>{reason} · {amount}</p>)}
      {Object.entries(diagnostic?.stages ?? {}).map(([stage, ms]) => <p key={stage}>{stage.replaceAll('_', ' ')} · {ms} ms</p>)}
      <p>{diagnostic?.valid_evaluations ?? 0} valid AI assessments · {diagnostic?.deterministic_evaluations ?? 0} locally evaluated · {diagnostic?.rejected_evaluations ?? 0} rejected assessments</p>
      {Object.entries(diagnostic?.evaluation_rejection_reasons ?? {}).map(([reason, count]) =>
        <p key={reason}>{reason.replaceAll('_', ' ')} · {count}</p>)}
      {Object.entries(state.provider_status ?? {}).map(([provider, usage]) =>
        <p key={provider}>{providerLabels[provider as RadarProvider]} · {usage.model || 'Unavailable'} · {usage.remaining_requests} requests
          and {usage.remaining_tokens} accounted tokens remaining {usage.cooldown_until && `· Cooldown until ${new Date(usage.cooldown_until).toLocaleString()}`}</p>)}
      {diagnostic?.provider_attempts?.map((entry, index) => <p key={index}>{[entry.stage, entry.status, entry.provider, entry.model, entry.http_status && `HTTP ${entry.http_status}`, entry.response_format, entry.finish_reason, entry.truncated && 'Truncated response', entry.message || entry.error, entry.tokens?.input !== undefined && `${entry.tokens.input} input tokens`,
        entry.tokens?.output !== undefined && `${entry.tokens.output} output tokens`,
        entry.tokens?.reasoning !== undefined && `${entry.tokens.reasoning} reasoning tokens`,
        !!entry.reserved_tokens && `${entry.reserved_tokens} reserved, ${entry.accounted_tokens} accounted, ${entry.released_tokens} released`,
        entry.uncertain && 'Provider total unconfirmed' ].filter(Boolean).join(' · ')}</p>)}
      {diagnostic?.recovered && <p>Recovered from a saved checkpoint.</p>}
    </details>}
    {state?.shortlist?.generated && <p>Last generated {new Date(state.shortlist.generated).toLocaleString()} · {state.shortlist.tavily_credits} Tavily credits today
      {state.shortlist.status === 'partial' && ' · Partial results'}</p>}
    {!state?.shortlist?.generated && state?.last_generated && <p>Last generated {new Date(state.last_generated).toLocaleString()}</p>}
    {state?.next_run && <p>Next scheduled run {new Date(state.next_run).toLocaleString()}</p>}
    {state?.engine === 'langgraph' && <details open={aiBlocks.length > 0 || undefined}>
      <summary>AI budgets and reset times</summary>
      {state.ai_allowances && <>
        {state.ai_allowances.scheduled && drawAllowance('Scheduled AI attempts', state.ai_allowances.scheduled)}
        {state.ai_allowances.manual && drawAllowance('Manual AI attempts', state.ai_allowances.manual)}
        {state.usage?.tokens_by_origin && <p>Scheduled tokens accounted {state.usage.tokens_by_origin.scheduled ?? 0} · Manual tokens accounted {state.usage.tokens_by_origin.manual ?? 0}</p>}
        {drawAllowance('Combined Radar attempts', state.ai_allowances.attempts)}
        {drawAllowance('Combined Radar tokens', state.ai_allowances.tokens)}
        {!!state.usage?.origins?.unclassified && <p>{state.usage.origins.unclassified} historical attempts have unknown origin and count toward scheduled and combined limits.</p>}
        {state.usage && <p>{state.usage.reserved_tokens ?? 0} initially reserved · {state.usage.reported_tokens} provider-reported · {state.usage.released_tokens ?? 0} released · {state.usage.uncertain_tokens ?? 0} held across {state.usage.uncertain_attempts ?? 0} outcomes without a confirmed total</p>}
      </>}
      {(['gemini', 'groq'] as const).map(provider => {
        const status = state.provider_status?.[provider];
        return status?.allowances && <div key={provider}>
          {drawAllowance(`${providerLabels[provider]} shared requests`, status.allowances.attempts)}
          {drawAllowance(`${providerLabels[provider]} shared tokens`, status.allowances.tokens)}
          {status.cooldown_until && <p>Cooldown ends {resetLabel(status.cooldown_until)}</p>}
        </div>;
      })}
    </details>}
      {state?.engine === 'langgraph' && <details open={consentOpen || (wantsAI && missingConsent.length > 0)}
        onToggle={event => setConsentOpen(event.currentTarget.open)}>
        <summary>Review and approve career excerpt</summary>
        <h3>Career excerpt for AI discovery</h3>
        <p>Only providers you approve receive this exact excerpt. Review it again after profile changes.</p>
        {state.career_excerpt ? <blockquote style={{ whiteSpace: 'pre-wrap' }}>{state.career_excerpt}</blockquote> : <p>Add career goals in My Profile to create an excerpt.</p>}
        {(['gemini', 'groq'] as const).map(provider => <div key={provider} className="tracker-actions">
          <p>{providerLabels[provider]} · {providerPurposes[provider]} · {consent[provider] ? 'Approved' : 'Approval required'}</p>
          <button className="secondary-button" disabled={busy || !state.career_excerpt || consent[provider]}
            onClick={() => void action(() => radarApi('/daily-radar/consent', 'PUT', { provider, excerpt_hash: state.excerpt_hash }))}>Approve {providerLabels[provider]} excerpt</button>
          <button className="secondary-button" disabled={busy || !consent[provider]}
            onClick={() => void action(() => radarApi('/daily-radar/consent', 'PUT', { provider, excerpt_hash: null }))}>Revoke {providerLabels[provider]} consent</button>
        </div>)}
      </details>}
    {settings && <details>
      <summary>Schedule and discovery settings</summary>
      {state?.search_usage && <p>Automatic Tavily credits used {state.search_usage.automatic} · Manual credits used {state.search_usage.manual}</p>}
      <form className="discovery-form" onSubmit={event => {
        event.preventDefault();
        void action(async () => { await syncRadarTracker(records); return radarApi<RadarState>('/daily-radar/settings', 'PUT', settings); });
      }}>
        <p>Automatic discovery requires the local backend to be running. Eco uses zero external AI. Deep runs on demand.</p>
        {state?.engine === 'langgraph' && <>
          <label>Scheduled mode<select value={settings.mode ?? 'eco'} onChange={event => setSettings({ ...settings, mode: event.target.value as 'eco' | 'smart' })}>
            <option value="eco">Eco</option><option value="smart">AI Discovery (Gemini + Groq)</option></select></label>
          <label><input type="checkbox" checked={settings.reverse_provider_roles ?? false}
            onChange={event => setSettings({ ...settings, reverse_provider_roles: event.target.checked })} />
            Reverse provider roles (Groq plans, Gemini evaluates)</label>
          <p>Discovery evidence comes from permitted independent sources.</p>
          <p>Scheduled runs share two attempts per day. Manual runs share four additional attempts per day. Each run can make one request per provider.</p>
          <label>Combined daily AI attempt limit<input type="number" required min={0} max={6} value={settings.ai_requests ?? 6}
            onChange={event => setSettings({ ...settings, ai_requests: Number(event.target.value) })} /></label>
          <label>Combined daily AI token limit<input type="number" required min={0} max={60000} value={settings.ai_tokens ?? 15000}
            onChange={event => setSettings({ ...settings, ai_tokens: Number(event.target.value) })} /></label>
          <label><input type="checkbox" checked={settings.required_location ?? false}
            onChange={event => setSettings({ ...settings, required_location: event.target.checked })} /> Require a sourced location matching My Profile</label>
        </>}
        <label><input type="checkbox" checked={settings.enabled} onChange={event => setSettings({ ...settings, enabled: event.target.checked })} /> Enable automatic discovery</label>
        <label>Daily time<input type="time" required value={settings.time} onChange={event => setSettings({ ...settings, time: event.target.value })} /></label>
        <label>Time zone<input required value={settings.timezone} onChange={event => setSettings({ ...settings, timezone: event.target.value })} /></label>
        <label><input type="checkbox" checked={settings.startup_only} onChange={event => setSettings({ ...settings, startup_only: event.target.checked })} /> Prefer startups and scale-ups</label>
        <label><input type="checkbox" checked={settings.strict_startup_categories ?? false}
          onChange={event => setSettings({ ...settings, strict_startup_categories: event.target.checked })} /> Require a confirmed startup or scale-up category</label>
        <label><input type="checkbox" checked={settings.required_work_mode ?? false}
          onChange={event => setSettings({ ...settings, required_work_mode: event.target.checked })} /> Require a sourced work arrangement matching My Profile</label>
        <label>Automatic daily Tavily cap<select value={settings.tavily_cap} onChange={event => setSettings({ ...settings, tavily_cap: Number(event.target.value) })}>
          {[0, 1, 2, 3].map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>Recommendation cooldown (days)<input type="number" min={0} max={60} required value={settings.cooldown_days}
          onChange={event => setSettings({ ...settings, cooldown_days: Number(event.target.value) })} /></label>
        <label>Diversity weight<input type="number" min={0} max={10} required value={settings.diversity_weight}
          onChange={event => setSettings({ ...settings, diversity_weight: Number(event.target.value) })} /></label>
        <button className="secondary-button" disabled={busy} type="submit">Save Radar settings</button>
      </form>
    </details>}
    </details>
    <section aria-label="Company recommendations" className="radar-company-recommendations">
    <h3>Company recommendations</h3>
    {state?.shortlist && !running && !rows.length && <p>No credible companies matched today’s Radar settings.</p>}
    {rows.map(row => <article key={row.id} className="company-row">
      <div><h3>{row.name}</h3><p>{[row.recommendation_type && ({ strong: 'Strong', adjacent: 'Adjacent', exploratory: 'Exploratory' })[row.recommendation_type], row.maturity && ({ early: 'Early-stage', growing: 'Growing', mature: 'Mature', unknown: 'Maturity unknown' })[row.maturity], row.category, row.location, row.domains?.[0] || row.industry].filter(Boolean).join(' · ')}</p>
        <p>{row.description}</p>{(preserved || row.novelty) && <p><strong>{preserved ? 'Existing recommendation' : row.novelty}</strong></p>}<p>{row.reason} {row.assessment}</p>
        <p>{row.confirmed_internship ? 'Internship advertised in source' : 'Internship availability unknown · Speculative outreach opportunity'} · {row.remote || 'Remote policy unknown'} · Discovered {row.first_seen.slice(0, 10)}</p>
        {row.signal && <p>{row.signal.kind} · <EvidenceLink url={row.signal.url}>Activity source</EvidenceLink></p>}
        {row.hiring && <p>{row.hiring.status} · <EvidenceLink url={row.hiring.board_url}>Employer job board</EvidenceLink></p>}
        <EvidenceLink url={row.source_url}>Source evidence</EvidenceLink>
        {row.website && <> · <EvidenceLink url={row.website}>Company website</EvidenceLink></>}
      </div>
      <div className="company-row-actions">
        <button className="secondary-button" onClick={() => onOpen(row.id)}>Open company</button>
        <Contribution companyId={row.id} onResearch={() => onOpen(row.id, 'Research')} />
        <button className="secondary-button" onClick={() => onOpen(row.id, 'Research')}>Research company</button>
        <button className="secondary-button" onClick={() => onOpen(row.id, 'Contacts')}>Find people and emails</button>
        <button className="secondary-button" onClick={() => onTrack({
            ...startupDraft(row), category: row.confirmed_internship ? 'Internship' : 'Cold outreach',
            applicationUrl: row.confirmed_internship ? row.signal?.url : undefined,
          })}>Track application</button>
          <ComposeEmailButton label="Compose email" context={{ company: row.name, companyId: row.id,
            startupId: row.id, advertised: row.confirmed_internship, purpose: row.confirmed_internship ? 'Advertised internship' : 'Speculative outreach' }} />
        <details><summary>More actions</summary><div className="tracker-actions">
          <button className="secondary-button" disabled={busy || row.watchlist} onClick={() => void mark(row, 'watchlist')}>{row.watchlist ? 'Company saved' : 'Save company'}</button>
          <button className="secondary-button" disabled={busy} onClick={() => void mark(row, 'dismiss')}>Dismiss</button>
        </div></details>
      </div>
    </article>)}
    </section>
    {!!products.length && <section aria-label="Emerging Products" className="radar-product-leads">
      <h3>Emerging Products</h3>
      <details><summary>View {products.length} product and project leads</summary>
        {products.map(product => <article key={product.id}>
          <h4>{product.name}</h4><p>{product.entity_type} · {product.description}</p>
          <EvidenceLink url={product.source_url}>Launch source</EvidenceLink>
        </article>)}
      </details>
    </section>}

  </section>;
}
