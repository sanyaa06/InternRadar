import { useEffect, useState, type FormEvent } from 'react';

const base = 'http://127.0.0.1:8000/api/v1';
async function request<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(base + path, {
    method, signal: AbortSignal.timeout(8000),
    ...(data !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'Check the research fields or backend configuration.');
  return body;
}

const TERMS = [
  ['roles', 'Preferred roles'], ['languages', 'Languages'], ['frameworks', 'Frameworks and libraries'],
  ['domains', 'Technical domains'], ['locations', 'Locations'], ['stages', 'Funding stages'],
  ['industries', 'Industries'], ['learning', 'Want to learn'], ['exclusions', 'Exclude'],
] as const;
type Terms = typeof TERMS[number][0];
interface Project {
  name: string; description: string; technologies: string[]; engineering_problems: string; achievements: string; portfolio_url: string;
}
type Profile = Record<Terms, string[]> & {
  research_excerpt: string; employment: string; education: string; remote: string; company_size: number | null; projects: Project[];
};
interface ProfileResponse { profile: Profile; excerpt_hash: string }
interface Provider { provider: 'gemini' | 'groq'; model: string; configured: boolean; free_only_confirmed: boolean; available: boolean }
interface Usage {
  requests: number; completed: number; failed: number; rate_limited: number; cache_hits: number;
  reserved_or_reported: number; input: number; output: number; reasoning: number;
  cooldown_until?: string; last_error?: string; budget: { requests: number; tokens: number };
}
export interface ResearchReport {
  id: string; company_id: string; mode: 'quick' | 'deep'; provider: string; model: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'interrupted' | 'deferred';
  created: string; updated: string; stale: boolean; progress: string; scope: string; profile_shared: boolean;
  company_hash: string; profile_hash: string; prompt_version: string; schema_version: number; cache_key: string;
  request_count: number; usage: Record<string, number>; warnings: string[];
  rejections?: Record<string, number>; source_collection?: string; source_mode?: 'stored' | 'web';
  company_website?: string; source_cache_hits?: number;
  grounding?: { credits: number; queries: { query: string; status: string }[]; website_evidence?: { url: string; corroboration?: string } };
  items: { section: string; text: string; kind: string; refs: string[] }[];
  people: { name: string; role: string; reason: string; ref: string }[];
  evidence: { id: string; quote: string; url: string; fields: string[]; source_kind?: string; dates?: string[]; retrieved?: string }[];
}
type ResearchState = { current: ResearchReport | null; cached: ResearchReport | null;
  grounding?: { available: boolean; stored_excerpts: number; quick_limit: number; deep_limit: number } };
const labels: Record<string, string> = {
  product: 'What the company builds', overview: 'Company overview', technical_domains: 'Relevant engineering domains',
  engineering_areas: 'Potential engineering contributions', profile_matches: 'Why it matches your profile', projects: 'Projects to highlight',
  hiring_evidence: 'Hiring evidence', observed_facts: 'Other sourced facts', growth_signals: 'Growth signals',
  outreach: 'Outreach approach', missing: 'Missing information', next_action: 'Next research action',
};
const freshProject: Project = { name: '', description: '', technologies: [], engineering_problems: '', achievements: '', portfolio_url: '' };
const terms = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean);
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Research request failed.';

export function ResearchSettings({ onProfileSaved, mode = 'all' }: { onProfileSaved: () => void; mode?: 'all' | 'profile' | 'providers' }) {
  const [profile, setProfile] = useState<Profile>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [usage, setUsage] = useState<Record<string, Usage>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(mode === 'profile');
  useEffect(() => {
    if (!open) return;
    let current = true;
    void Promise.all([request<ProfileResponse>('/profile'), request<Provider[]>('/ai/providers'), request<Record<string, Usage>>('/ai/usage')])
      .then(([result, enabled, counts]) => {
        if (current) { setProfile(result.profile); setProviders(enabled); setUsage(counts); setError(''); }
      }).catch(error => { if (current) setError(errorText(error)); });
    return () => { current = false; };
  }, [open]);
  function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile) return;
    const fields = new FormData(event.currentTarget);
    const result = { ...profile };
    for (const [key] of TERMS) result[key] = terms(String(fields.get(key) ?? ''));
    for (const key of ['education', 'employment', 'remote', 'research_excerpt'] as const) result[key] = String(fields.get(key) ?? '');
    result.company_size = fields.get('company_size') ? Number(fields.get('company_size')) : null;
    result.projects = profile.projects.map((_, i) => {
      const field = (key: keyof Project) => String(fields.get(`${key}-${i}`) ?? '');
      return { name: field('name'), description: field('description'), technologies: terms(field('technologies')),
        engineering_problems: field('engineering_problems'), achievements: field('achievements'), portfolio_url: field('portfolio_url') };
    }).filter(project => project.name.trim());
    setError(''); setNotice('');
    void request<ProfileResponse>('/profile', 'PUT', result).then(response => {
      setProfile(response.profile); setNotice('Profile saved locally.'); onProfileSaved();
    }).catch(error => setError(errorText(error)));
  }
  function saveBudget(event: FormEvent<HTMLFormElement>, provider: string) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setError(''); setNotice('');
    void request(`/ai/usage/${provider}`, 'PUT', { requests: Number(fields.get('requests')), tokens: Number(fields.get('tokens')) })
      .then(() => request<Record<string, Usage>>('/ai/usage')).then(result => { setUsage(result); setNotice('Local limits saved.'); })
      .catch(error => setError(errorText(error)));
  }
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{mode === 'profile' ? 'Technical profile' : mode === 'providers' ? 'AI providers and budgets' : 'Technical profile and AI budgets'}</summary>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {mode !== 'providers' && profile && <form className="discovery-form" onSubmit={saveProfile}>
      <div className="tracker-filters">
        {TERMS.map(([key, label]) => <label key={key}>{label}<input name={key} defaultValue={profile[key].join(', ')} /></label>)}
        <label>Remote preference<input name="remote" defaultValue={profile.remote} /></label>
        <label>Preferred maximum team size<input name="company_size" type="number" min={1} max={10000} defaultValue={profile.company_size ?? undefined} /></label>
      </div>
      <label>Education<textarea name="education" defaultValue={profile.education} maxLength={800} /></label>
      <label>Internship and work experience<textarea name="employment" defaultValue={profile.employment} maxLength={800} /></label>
      {profile.projects.map((project, index) => <fieldset key={index}><legend>Project {index + 1}</legend>
        <label>Name<input name={`name-${index}`} defaultValue={project.name} maxLength={120} /></label>
        <label>Description<textarea name={`description-${index}`} defaultValue={project.description} maxLength={800} /></label>
        <label>Technologies<input name={`technologies-${index}`} defaultValue={project.technologies.join(', ')} /></label>
        <label>Engineering problems<textarea name={`engineering_problems-${index}`} defaultValue={project.engineering_problems} maxLength={800} /></label>
        <label>Achievements<textarea name={`achievements-${index}`} defaultValue={project.achievements} maxLength={800} /></label>
        <label>Portfolio or GitHub URL<input name={`portfolio_url-${index}`} type="url" defaultValue={project.portfolio_url} maxLength={400} /></label>
      </fieldset>)}
      {profile.projects.length < 12 && <button type="button" className="secondary-button" onClick={() =>
        setProfile({ ...profile, projects: [...profile.projects, freshProject] })}>Add project</button>}
      <label>Optional excerpt for sharing during research<textarea name="research_excerpt" defaultValue={profile.research_excerpt}
        maxLength={1200} placeholder="List relevant skills or describe one project you would like to share." /></label>
      <p>Clear a project name and save to remove it. You can review and approve the excerpt before each research request.</p>
      <button className="primary-button">Save technical profile</button>
    </form>}
    {mode !== 'profile' && <p>Daily counters use UTC and track local requests and token usage. Provider quota is separate.</p>}
    {mode !== 'profile' && providers.map(provider => {
      const value = usage[provider.provider];
      if (!value) return null;
      return <form className="discovery-form" key={provider.provider} onSubmit={event => saveBudget(event, provider.provider)}>
        <strong>{provider.provider} · {provider.model || 'Model unset'}</strong>
        <p>{provider.available ? 'Configured for explicit research' : provider.configured ? 'Free-only confirmation required' : 'Backend configuration missing'}</p>
        <p>{value.requests} requests · {value.completed} succeeded · {value.failed + value.rate_limited} failed · {value.cache_hits} cache hits</p>
        <p>Reported tokens · {value.input} input · {value.output} output · {value.reasoning} reasoning. Local budget counted {value.reserved_or_reported} tokens.</p>
        {value.cooldown_until && <p>Cooldown until {new Date(value.cooldown_until).toLocaleString()}</p>}
        {value.last_error && <p>{value.last_error}</p>}
        <label>Daily requests<input name="requests" type="number" min={0} max={100} defaultValue={value.budget.requests} required /></label>
        <label>Daily tokens<input name="tokens" type="number" min={0} max={500000} defaultValue={value.budget.tokens} required /></label>
        <button className="secondary-button">Save {provider.provider} limits</button>
      </form>;
    })}
  </details>;
}

export function CompanyResearch({ companyId, onComplete }: { companyId: string; onComplete: () => void }) {
  const [state, setState] = useState<ResearchState>({ current: null, cached: null });
  const [profile, setProfile] = useState<ProfileResponse>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [mode, setMode] = useState<'quick' | 'deep'>('quick');
  const [provider, setProvider] = useState('auto');
  const [share, setShare] = useState(false);
  const [sourceMode, setSourceMode] = useState<'stored' | 'web'>('stored');
  const [deepLimit, setDeepLimit] = useState<number>();
  const [profileVersion, setProfileVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cache, setCache] = useState('');
  const current = state.current;
  useEffect(() => {
    let mounted = true;
    void request<ResearchState>(`/discovery/companies/${companyId}/research`)
      .then(value => { if (mounted) setState(value); }).catch(error => { if (mounted) setError(errorText(error)); });
    void Promise.all([request<ProfileResponse>('/profile'), request<Provider[]>('/ai/providers')])
      .then(([value, available]) => { if (mounted) { setProfile(value); setProviders(available); } })
      .catch(error => { if (mounted) setError(errorText(error)); });
    return () => { mounted = false; };
  }, [companyId, profileVersion]);
  useEffect(() => {
    if (!current || current.status !== 'running') return;
    let stopped = false;
    const id = current.id;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const report = await request<ResearchReport>(`/discovery/research/${id}`);
        if (stopped) return;
        const terminal = report.status !== 'running';
        setState(previous => ({ ...previous, current: report, cached: terminal && report.items.length ? report : previous.cached }));
        if (terminal) { onComplete(); return; }
      } catch (caught) { if (!stopped) setError(errorText(caught)); }
      if (!stopped) timer = window.setTimeout(poll, 1400);
    };
    timer = window.setTimeout(poll, 800);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [current?.id, current?.status, onComplete]);
  async function run(refresh: boolean) {
    setBusy(true); setError('');
    try {
      const response = await request<{ report: ResearchReport; cache: string }>(`/discovery/companies/${companyId}/research`, 'POST', {
        mode, provider, refresh, share_profile: share, expected_profile_hash: share ? profile?.excerpt_hash : undefined,
        source_mode: sourceMode, search_limit: sourceMode === 'web' ? searchLimit : undefined,
      });
      setCache(response.cache);
      setState(previous => ({ ...previous, current: response.report, cached: response.report.items.length ? response.report : previous.cached }));
    } catch (caught) { setError(errorText(caught)); }
    finally { setBusy(false); }
  }
  const report = (current?.items.length ? current : state.cached);
  const discardReasons = Object.entries(current?.rejections ?? {})
    .filter(([reason, count]) => reason.trim() && Number.isInteger(count) && count > 0);
  const webAvailable = !!state.grounding?.available;
  const searchLimit = mode === 'quick' ? state.grounding?.quick_limit ?? 2 : deepLimit ?? state.grounding?.deep_limit ?? 4;
  const recommended = webAvailable && (state.grounding?.stored_excerpts ?? 0) < 2;
  const allowed = providers.some(item => item.available && (provider === 'auto' || item.provider === provider))
    && (sourceMode === 'stored' || webAvailable);
  return <section className="discovery-form">
    <h3>AI company research</h3>
    <ResearchSettings onProfileSaved={() => { setShare(false); setProfileVersion(value => value + 1); }} />
    <label>Evidence source<select value={sourceMode} onChange={event => setSourceMode(event.target.value as typeof sourceMode)}>
      <option value="stored">Stored evidence only</option>
      <option value="web" disabled={!webAvailable}>Web-enhanced research{recommended ? ' (recommended)' : ''}</option>
    </select></label>
    {recommended && <p>Stored evidence is limited. Web-enhanced research can look for public company sources.</p>}
    {!webAvailable && state.grounding && <p>Web-enhanced research requires a confirmed free-only Tavily key.</p>}
    {sourceMode === 'web' && mode === 'deep' && <label>Maximum Tavily credits
      <select value={searchLimit} onChange={event => setDeepLimit(Number(event.target.value))}>
        {[1, 2, 3, 4, 5, 6].map(value => <option key={value}>{value}</option>)}
      </select>
    </label>}
    <p>Up to {sourceMode === 'web' ? searchLimit : 0} Tavily credits · {mode === 'quick' ? '2 AI attempts and 1 successful generation' : '4 AI attempts'}.</p>
    {error && <p role="alert">{error}</p>}
    {!providers.some(item => item.available) && <p>Configure a free-only research provider to generate a new report.</p>}
    <div className="tracker-filters">
      <label>Mode<select value={mode} onChange={event => setMode(event.target.value as typeof mode)}><option value="quick">Quick</option><option value="deep">Deep</option></select></label>
      <label>Provider<select value={provider} onChange={event => setProvider(event.target.value)}><option value="auto">Automatic</option>
        {providers.map(item => <option key={item.provider} value={item.provider} disabled={!item.available}>{item.provider}</option>)}</select></label>
    </div>
    {profile && <p>{profile.profile.projects.length || profile.profile.employment || profile.profile.education ||
      TERMS.some(([key]) => profile.profile[key].length) || profile.profile.research_excerpt
      ? 'Technical profile saved.' : 'No technical profile configured.'} {share ? 'Personalized research approved for the excerpt below.' : 'General research. Your profile will stay local.'}</p>}
    {profile?.profile.research_excerpt.trim() && <details><summary>Review optional profile excerpt</summary>
      <blockquote>{profile.profile.research_excerpt}</blockquote>
      <label><input type="checkbox" checked={share} onChange={event => setShare(event.target.checked)} /> Share this excerpt with the research provider</label>
    </details>}
    {profile && !profile.profile.research_excerpt.trim() && <p>Save a research excerpt in Technical profile to opt into personalized research.</p>}
    <div className="tracker-actions">
      <button type="button" className="primary-button" disabled={busy || current?.status === 'running' || !allowed} onClick={() => void run(false)}>AI Research</button>
      {report && <button type="button" className="secondary-button" disabled={busy || current?.status === 'running' || !allowed} onClick={() => void run(true)}>Refresh research</button>}
    </div>
    {current && <p aria-live="polite">{current.progress} · {cache === 'hit' ? 'cached report · 0 new external requests' : `${current.request_count} AI attempts`}</p>}
    {current?.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
    {discardReasons.length > 0 && <details><summary>Why entries were discarded ({discardReasons.reduce((total, [, count]) => total + count, 0)})</summary>
      <ul>{discardReasons.map(([reason, count]) => <li key={reason}>{reason} · {count}</li>)}</ul>
    </details>}
    {report && <div>
      <p>{report.provider} · {report.model} · {new Date(report.updated).toLocaleString()} · {report.scope}</p>
      {report.grounding && <p>Original run · {report.grounding.credits} Tavily credits · {report.source_cache_hits ?? 0} source cache hits</p>}
      {report.company_website && <p><a href={report.company_website} target="_blank" rel="noreferrer">Official company website</a>
        {report.grounding?.website_evidence?.corroboration && <> · <a href={report.grounding.website_evidence.corroboration} target="_blank" rel="noreferrer">Identity evidence</a></>}
      </p>}
      {!!report.grounding?.queries.length && <details><summary>Public searches</summary>
        <ul>{report.grounding.queries.map(item => <li key={item.query}>{item.query} · {item.status}</li>)}</ul>
      </details>}
      <p>{report.source_collection ?? 'Stored evidence only'} · {report.profile_shared ? 'Approved profile excerpt shared' : 'General research without a profile excerpt'}</p>
      {report.stale && <p>Source evidence or the shared profile excerpt has changed. Refresh to update this report.</p>}
      <p>{report.evidence.length} supplied evidence excerpts · {report.request_count} attempts · {report.usage.input ?? 'unreported'} input tokens · {report.usage.output ?? 'unreported'} output tokens · {report.usage.reasoning ?? 'unreported'} reasoning tokens</p>
      {Object.entries(labels).map(([section, label]) => {
        const items = report.items.filter(item => item.section === section);
        return items.length > 0 && <section key={section}><h4>{label}</h4>
          {items.map((item, i) => <p key={i}>{item.kind === 'inference' && <strong>Inference · </strong>}{item.text} {item.refs.length > 0 && <small>[{item.refs.join(', ')}]</small>}</p>)}
        </section>;
      })}
      {!report.items.some(item => item.section === 'hiring_evidence') && <p>No validated hiring evidence in the supplied sources.</p>}
      {report.people.length > 0 && <section><h4>Publicly sourced people</h4>{report.people.map(item =>
        <p key={`${item.name}-${item.role}`}>{item.name} · {item.role} · {item.reason} [{item.ref}]</p>)}</section>}
      <details><summary>Research evidence</summary>{report.evidence.map(item => <div key={item.id}>
        <p>{item.id} · {item.source_kind} · {item.fields.join(', ')}{item.dates?.length ? ` · Published ${item.dates.map(date => date.slice(0, 10)).join(', ')}` : ''}{item.retrieved && ` · Retrieved ${item.retrieved.slice(0, 10)}`}</p><blockquote>{item.quote}</blockquote>
        <a href={item.url} target="_blank" rel="noreferrer">Open source</a>
      </div>)}</details>
    </div>}
  </section>;
}
