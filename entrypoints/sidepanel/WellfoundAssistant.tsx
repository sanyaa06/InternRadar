import { useEffect, useState } from 'react';
import { wellfoundListingKey, type EmploymentType } from '@/src/intelligence/sourceCapture';
import { publicUrl } from '@/src/intelligence/quality';
import { getOpportunities, saveOpportunity, updateOpportunityIf } from '@/src/storage/opportunities';
import { fromOpportunity } from '@/src/storage/applicationViews';
import type { Application, ApplicationDraft } from '@/src/types/application';
import type { Opportunity } from '@/src/types/opportunity';
import { startupDraft } from './Discover';
import { ContactIntelligence } from './ContactIntelligence';
import { CompanyResearch } from './CompanyResearch';
import { useComposer } from './OutreachComposer';

const STAGES = [
  ['identity', 'Verify company identity', 1],
  ['vacancy', 'Find corresponding official vacancy', 1],
  ['research', 'Research company', 2],
  ['fit', 'Assess technical fit', 0],
  ['contacts', 'Find relevant people and emails', 2],
  ['outreach', 'Prepare outreach recommendations', 0],
] as const;
type Channel = { kind: string; value: string; url: string };
type PageCheck = { url: string; status: string; reason?: string };
type Stage = typeof STAGES[number][0];
interface ListingInputs {
  company: string; role: string; website: string; notes: string; applied: boolean;
  employmentType: EmploymentType; location: string; requirements: string; stages: Stage[];
}
interface Investigation {
  id: string;
  status: string;
  credits: number;
  max_credits: number;
  company_id?: string;
  company?: { name: string; website?: string; description?: string; location?: string; industry?: string; size?: number; stage?: string };
  request: { company: string; role: string; website?: string; url: string; stages: Stage[] };
  stages: Record<Stage, { status: string; detail: string }>;
  choices?: { id: string; name: string; website?: string; location?: string }[];
  website_choices?: string[];
  vacancy?: { status: string; url?: string; title?: string; excerpt?: string; published?: string };
  fit?: { score: number | null; matches: string[]; projects: { name: string }[]; experience?: string[]; missing?: string[] };
  research?: { evidence: { id: string; url: string; quote: string; fields: string[] }[];
    items: { section: string; text: string; kind: string }[] };
  contacts?: { contacts: { id: string; name: string; title: string; emails: string[]; profiles: string[];
    evidence: { url?: string; quote?: string }[] }[];
    channels: Channel[] };
  parents?: { name: string; website: string; url: string; quote: string; contacts: { name: string; title: string }[]; channels: Channel[] }[];
  search_diagnostics?: { stage: Stage; query: string; status: string; results?: number; sources?: { url: string; title: string }[];
    rejected?: { url: string; reason: string }[] }[];
  official_diagnostics?: Record<string, PageCheck[]>;
  source_decisions?: Record<string, string>;
  missing_information?: string[];
  contact_diagnostics?: { official_people: number; reused_people: number; published_channels: number; parent_channels: number; legal_channels: number };
  outreach_blocked?: boolean;
}

async function request<T>(path = '', data?: object): Promise<T> {
  const response = await fetch(`http://127.0.0.1:8000/api/v1/investigations${path}`, {
    signal: AbortSignal.timeout(8000),
    ...(data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(typeof value.detail === 'string' ? value.detail : 'Check the company, listing URL, and official homepage.');
  return value as T;
}

function Link({ url, label }: { url?: string; label: string }) {
  const href = url && publicUrl(url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : null;
}

function ChannelList({ channels }: { channels: Channel[] }) {
  return <>{channels.map(channel => <p key={channel.value}>
    {channel.kind === 'Company email' ? 'General corporate email' : channel.kind} · {channel.value} · <Link url={channel.url} label="Source" />
    {/legal|grievance|privacy/i.test(channel.kind) && ' · Not for internship outreach'}
  </p>)}</>;
}

export function WellfoundAssistant({ url, records, onOpen, onTrack, onExisting }: {
  url: string; records: Application[]; onOpen: (id: string) => void;
  onTrack: (draft: ApplicationDraft) => void; onExisting: (id: string) => void;
}) {
  const [company, setCompany] = useState('');
  const [role, setRole] = useState('');
  const [website, setWebsite] = useState('');
  const [notes, setNotes] = useState('');
  const [applied, setApplied] = useState(false);
  const [employmentType, setEmploymentType] = useState<EmploymentType>('Unknown');
  const [location, setLocation] = useState('');
  const [requirements, setRequirements] = useState('');
  const [stages, setStages] = useState<Stage[]>(STAGES.map(([key]) => key));
  const [run, setRun] = useState<Investigation>();
  const [saved, setSaved] = useState<Opportunity>();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [panel, setPanel] = useState<'contacts' | 'research'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recipient, setRecipient] = useState('');
  const [inputsReady, setInputsReady] = useState(false);
  const inputsKey = `internradar_investigation_inputs:${wellfoundListingKey(url)}`;
  const openComposer = useComposer();
  const running = run?.status === 'running';
  const linked = records.find(record => (saved && record.opportunityId === saved.id) ||
    (record.originalUrl && wellfoundListingKey(record.originalUrl) === wellfoundListingKey(url)));
  const applicationConfirmed = Boolean(linked && (linked.submittedDate || linked.status === 'Applied'));
  const cap = STAGES.reduce((sum, [key, , credits]) => sum + (stages.includes(key) ? credits : 0), 0);

  useEffect(() => {
    let active = true;
    const apply = (value: ListingInputs) => {
      setCompany(value.company); setRole(value.role); setWebsite(value.website); setNotes(value.notes);
      setApplied(value.applied); setLocation(value.location); setRequirements(value.requirements);
      setEmploymentType(value.employmentType); setStages(value.stages);
    };
    const storage = browser.storage.session;
    const changed: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      const input = changes[inputsKey]?.newValue as ListingInputs | undefined;
      if (active && area === 'session' && input) apply(input);
    };
    if (storage) browser.storage.onChanged.addListener(changed);
    void Promise.all([getOpportunities().catch(() => []), storage?.get(inputsKey).catch(() => undefined)]).then(([items, pending]) => {
      const opportunity = items.find(item => item.originalUrl && wellfoundListingKey(item.originalUrl) === wellfoundListingKey(url));
      if (!active) return;
      if (opportunity) setSaved(opportunity);
      const input = pending?.[inputsKey] as ListingInputs | undefined;
      if (input) apply(input);
      else if (opportunity) apply({
        company: opportunity.companyName ?? '', role: opportunity.sourceRole ?? '', website: opportunity.companyWebsite ?? '',
        notes: opportunity.sourceNotes ?? '', applied: Boolean(opportunity.applicationSubmitted), location: opportunity.location ?? '',
        requirements: opportunity.requirements ?? '', employmentType: opportunity.employmentType ?? 'Unknown', stages: STAGES.map(([key]) => key),
      });
      setInputsReady(true);
    });
    void request<Investigation | null>(`?url=${encodeURIComponent(url)}`).then(value => {
      if (active && value?.id && value.stages && value.request) setRun(value);
    }).catch(() => undefined);
    return () => { active = false; if (storage) browser.storage.onChanged.removeListener(changed); };
  }, [url, inputsKey]);

  const inputSignature = JSON.stringify({ company, role, website, notes, applied, employmentType, location, requirements, stages });
  useEffect(() => {
    if (!inputsReady || !browser.storage.session) return;
    const timer = setTimeout(() => {
      void browser.storage.session.set({ [inputsKey]: JSON.parse(inputSignature) }).catch(() => undefined);
    }, 100);
    return () => clearTimeout(timer);
  }, [inputsKey, inputSignature, inputsReady]);

  useEffect(() => {
    if (!run?.id || !running) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const latest = await request<Investigation>(`/${run.id}`);
        if (!active) return;
        setRun(latest);
        if (latest.status !== 'running') return;
      } catch {
        if (!active) return;
        setError('The local backend is unavailable. The saved investigation can resume when it reconnects.');
      }
      timer = setTimeout(poll, 1000);
    };
    timer = setTimeout(poll, 700);
    return () => { active = false; clearTimeout(timer); };
  }, [run?.id, running]);

  const companyId = run?.company_id;
  const investigationId = run?.id;
  const savedId = saved?.id;
  useEffect(() => {
    if (!companyId || !savedId || !investigationId) return;
    void updateOpportunityIf(savedId, item => (!item.startupId || item.startupId === companyId)
      && item.investigationId !== investigationId, item => ({ ...item, startupId: companyId, investigationId })).catch(() => undefined);
  }, [companyId, investigationId, savedId]);

  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try { await work(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'The action could not finish. Try again.'); }
    finally { setBusy(false); }
  }

  async function saveAndMaybeResearch(research: boolean) {
    await act(async () => {
      const name = company.trim();
      if (!name) throw new Error('Enter the company name shown on the listing.');
      const site = website.trim() || undefined;
      if (site && !publicUrl(site)) throw new Error('Enter a public company website URL.');
      const result = await saveOpportunity({ source: 'Wellfound', captureType: 'Opportunity',
        text: [name, role.trim(), requirements.trim()].filter(Boolean).join('\n'),
        originalUrl: url, sourcePageUrl: url, companyName: name, sourceRole: role.trim() || undefined,
        companyWebsite: site, sourceNotes: notes, applicationSubmitted: applied,
        employmentType, location: location.trim() || undefined, requirements: requirements.trim() || undefined,
      });
      if (!result.opportunity) throw new Error('The listing could not be saved.');
      if (result.duplicate && saved?.id === result.opportunity.id && result.opportunity.applicationSubmitted !== applied) {
        await updateOpportunityIf(saved.id, () => true, item => ({ ...item, applicationSubmitted: applied }));
        setSaved({ ...result.opportunity, applicationSubmitted: applied });
      } else setSaved(result.opportunity);
      setNotice(result.duplicate ? 'Reused the saved listing and its existing edits.' : 'Listing saved locally.');
      setEditing(false);
      if (research) {
        const started = await request<Investigation>('', { url, company: name, role: role.trim(), website: site,
          employment_type: employmentType, location: location.trim(), stages });
        setRun(started);
      }
    });
  }

  const organization = run?.company?.name ?? saved?.companyName ?? company;
  const selectedContact = run?.contacts?.contacts.find(person => person.id === recipient);
  const contactDraft = companyId ? startupDraft({ id: companyId, name: organization,
    source_url: url, website: run?.company?.website, location: run?.company?.location }) : undefined;

  return <section className="discovery-form">
    <h2>Wellfound Opportunity Assistant</h2>
    <p><Link url={url} label="Open original listing" /></p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {(!run && !saved || editing) && <form onSubmit={event => { event.preventDefault(); void saveAndMaybeResearch(true); }}>
      <label>Listing URL<input readOnly value={url} /></label>
      <label>Company name<input required maxLength={120} value={company} onChange={event => setCompany(event.target.value)} /></label>
      <label>Role or area of interest<input maxLength={120} value={role} onChange={event => setRole(event.target.value)} /></label>
      <div className="tracker-actions">
        <button className="primary-button" disabled={busy || running}>Research opportunity</button>
        <button type="button" className="secondary-button" disabled={busy || running} onClick={() => void saveAndMaybeResearch(false)}>Just save for later</button>
      </div>
      <p>Up to {cap} Tavily credits. Standard research uses zero AI requests.</p>
      <details><summary>Research settings</summary>
        <div className="tracker-actions">
          <button type="button" className="secondary-button" onClick={() => setStages(['identity', 'vacancy'])}>Lightweight · up to 2 credits</button>
          <button type="button" className="secondary-button" onClick={() => setStages(STAGES.map(([key]) => key))}>Full investigation</button>
        </div>
        {STAGES.map(([key, label]) => <label key={key}><input type="checkbox" checked={stages.includes(key)}
          onChange={event => setStages(previous => event.target.checked ? [...previous, key] : previous.filter(value => value !== key))} /> {label}</label>)}
      </details>
      <details><summary>Optional details</summary>
        <label>Official company website<input type="url" value={website} onChange={event => setWebsite(event.target.value)} /></label>
        <label>Personal notes<textarea value={notes} onChange={event => setNotes(event.target.value)} /></label>
        <label><input type="checkbox" checked={applied} onChange={event => setApplied(event.target.checked)} /> I submitted an application</label>
        <label>Employment type<select value={employmentType} onChange={event => setEmploymentType(event.target.value as EmploymentType)}>
          {['Unknown', 'Internship', 'Full-time', 'Full-time / Internship', 'Part-time', 'Contract'].map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>Location<input maxLength={100} value={location} onChange={event => setLocation(event.target.value)} /></label>
        <label>Requirements<textarea value={requirements} onChange={event => setRequirements(event.target.value)} /></label>
      </details>
    </form>}
    {(run || saved) && <>
      <h3>{organization}{run?.request.role || saved?.sourceRole ? ` · ${run?.request.role || saved?.sourceRole}` : ''}</h3>
      <p>{applicationConfirmed ? 'Application confirmed in Tracker.' : applied ? 'Apply confirmation will be carried into Tracker when you create the record.'
        : 'Application submission unconfirmed.'}</p>
      {run && <>
        <p role="status">{run.status.replaceAll('_', ' ')} · {run.credits} of {run.max_credits} Tavily credits used</p>
        {running && <ol className="investigation-progress" aria-label="Investigation progress">
          {STAGES.filter(([key]) => run.stages[key].status !== 'skipped').map(([key, label]) => <li key={key} data-status={run.stages[key].status}>{label} · {run.stages[key].status}</li>)}
        </ol>}
        <p>{run.stages.identity.detail}</p>
        {run.choices?.map(choice => <button className="secondary-button" key={choice.id} disabled={busy || running}
          onClick={() => void act(async () => setRun(await request(`/${run.id}/retry`, { company_id: choice.id })))}>
          {choice.name} · {choice.website ?? choice.location ?? 'No website on file'}</button>)}
        {run.website_choices?.map(site => <button className="secondary-button" key={site} disabled={busy || running}
          onClick={() => { setWebsite(site); setEditing(true); }}>Use {site}</button>)}
        {run.company?.website && <p><Link url={run.company.website} label="Official company website" /></p>}
        {run.company?.industry && <p>{run.company.industry}{run.company.size ? ` · Team size ${run.company.size}` : ''}</p>}
        {run.research?.evidence.filter(item => item.fields.some(field => /^(Growth|Hiring)/.test(field))).slice(0, 2)
          .map(item => <p key={item.id}>{item.quote} · <Link url={item.url} label="Published signal" /></p>)}
        {run.vacancy && <p>{run.vacancy.status}{run.vacancy.url && <> · <Link url={run.vacancy.url} label={run.vacancy.title ?? 'Open official vacancy'} /></>}</p>}
        {run.fit && (run.fit.score === null || (run.fit.score === 0 && run.stages.identity.status === 'partial' && !run.research?.evidence.length)
          ? <p>Technical fit unknown — insufficient evidence.</p>
          : <p>Local technical fit {run.fit.score}/100{run.fit.matches.length ? ` · ${run.fit.matches.join(', ')}` : ' · No supported overlap yet'}
            {!!run.fit.projects.length && ` · Projects: ${run.fit.projects.map(project => project.name).join(', ')}`}</p>)}
        {!!run.fit?.experience?.length && <p>Relevant experience in your profile · {run.fit.experience.join(', ')}</p>}
        {run.fit?.missing?.map(item => <p key={item}>{item}</p>)}
        {run.contacts && <label>Professional contact<select value={recipient} onChange={event => setRecipient(event.target.value)}>
          <option value="">Choose a contact</option>
          {run.contacts.contacts.slice(0, 10).map(person => <option key={person.id} value={person.id}>{person.name} · {person.title}</option>)}
        </select></label>}
        {selectedContact?.emails.map(email => <p key={email}>{email}</p>)}
        {selectedContact?.profiles.map(profile => <p key={profile}><Link url={profile} label="Published professional profile" /></p>)}
        {selectedContact?.evidence?.length ? <details><summary>Contact evidence</summary>
          {selectedContact.evidence.map((item, index) => <p key={index}>{item.quote} · <Link url={item.url} label="Source" /></p>)}
        </details> : null}
        {!!run.contacts?.channels.length && <ChannelList channels={run.contacts.channels} />}
        {run.parents?.map(parent => <section key={parent.website}>
          <h4>{parent.name} · Parent organization</h4>
          <p><Link url={parent.url} label="Published ownership evidence" /> · Alternative routes</p>
          {parent.contacts.map(contact => <p key={contact.name}>{contact.name} · {contact.title} at {parent.name}</p>)}
          <ChannelList channels={parent.channels} />
        </section>)}
        {run.contacts && !run.contacts.contacts.length && !run.contacts.channels.length && !run.parents?.length && <p>No sourced contacts found. Use the original application channel.</p>}
        {run.stages.outreach.detail && <p>{run.stages.outreach.detail}</p>}
        <details><summary>Investigation stages and evidence</summary>
          <ul>{STAGES.map(([key, label]) => <li key={key}>{label} · {run.stages[key].status}{run.stages[key].detail && ` · ${run.stages[key].detail}`}</li>)}</ul>
          {run.vacancy?.excerpt && <blockquote>{run.vacancy.excerpt}</blockquote>}
          {run.research?.evidence.map(item => <p key={item.id}>{item.quote} · <Link url={item.url} label="Source" /></p>)}
          {run.research?.items.filter(item => item.kind === 'inference').map(item => <p key={item.text}>Suggested · {item.text}</p>)}
        </details>
        <details><summary>Retrieval diagnostics · {run.credits} / {run.max_credits} credits</summary>
          {run.search_diagnostics?.map((query, index) => <details key={index}>
            <summary>{query.stage} · {query.query} · {query.status} · {query.results ?? 0} results</summary>
            <ul>{query.sources?.map(source => <li key={source.url}><Link url={source.url} label={source.title || source.url} />
              {' · '}{run.source_decisions?.[source.url] ?? 'Pending review'}</li>)}
              {query.rejected?.map(source => <li key={source.url}>{source.url} · {source.reason}</li>)}</ul>
          </details>)}
          {!run.search_diagnostics && <p>Per-query diagnostics were unavailable for this saved run.</p>}
          {!!run.official_diagnostics && <><h4>Official pages checked</h4>
            <ul>{Object.values(run.official_diagnostics).flat().map((item, index) => <li key={index}>
              <Link url={item.url} label={item.url} /> · {item.status}{item.reason && ` · ${item.reason}`}
            </li>)}</ul></>}
          {run.contact_diagnostics && <p>{run.contact_diagnostics.official_people} people from official pages · {run.contact_diagnostics.reused_people} from reused search evidence · {run.contact_diagnostics.published_channels} company channels · {run.contact_diagnostics.parent_channels} parent channels · {run.contact_diagnostics.legal_channels} legal or grievance channels</p>}
          {!!run.missing_information?.length && <><h4>Missing information</h4><ul>{run.missing_information.map(item => <li key={item}>{item}</li>)}</ul></>}
        </details>
      </>}
      <div className="tracker-actions">
        {running && <button className="secondary-button" disabled={busy} onClick={() => void act(async () => {
          await request(`/${run.id}/cancel`, {}); setNotice('Cancellation requested. The current stage may finish.');
        })}>Cancel after current stage</button>}
        {run && ['interrupted', 'cancelled', 'partial'].includes(run.status) && <button className="secondary-button" disabled={busy}
          onClick={() => void act(async () => setRun(await request(`/${run.id}/retry`, {})))}>Retry unfinished stages</button>}
        {!running && <button className="secondary-button" disabled={busy} onClick={() => setEditing(value => !value)}>{editing ? 'Close inputs' : 'Research options'}</button>}
        {companyId && <><button className="secondary-button" onClick={() => onOpen(companyId)}>Open company</button>
          <button className="secondary-button" onClick={() => setPanel('contacts')}>Find additional contacts</button>
          <button className="secondary-button" onClick={() => setPanel('research')}>Company research and optional AI</button></>}
        {saved && <button className="secondary-button" onClick={() => {
          if (linked) { onExisting(linked.id); return; }
          onTrack({ ...fromOpportunity(saved, saved.structured.roleTitles[0]?.id), startupId: companyId ?? saved.startupId,
            status: applied || saved.applicationSubmitted ? 'Applied' : 'Shortlisted' });
        }}>{linked ? 'Open Tracker' : 'Track application'}</button>}
        {!run?.outreach_blocked && <button className="secondary-button" onClick={() => openComposer({
          company: organization, role: run?.request.role || saved?.sourceRole, companyId, startupId: companyId,
          opportunityId: saved?.id, applicationId: linked?.id, applicationConfirmed, applicationPlatform: 'Wellfound',
          vacancyEvidence: run?.vacancy?.status === 'Confirmed corresponding vacancy' ? run.vacancy.excerpt : undefined,
          contact: selectedContact?.name, contactRole: selectedContact?.title, recipients: selectedContact?.emails,
          purpose: applicationConfirmed ? 'Follow-up introduction after applying' : 'Speculative outreach',
        })}>Prepare supplementary outreach</button>}
      </div>
      {run?.outreach_blocked && <p>Application instructions request no direct contact. Use the official application channel.</p>}
      {panel === 'contacts' && contactDraft && <ContactIntelligence initiallyOpen draft={{ ...contactDraft, startupId: companyId! }}
        records={records} onTrack={onTrack} />}
      {panel === 'research' && companyId && <CompanyResearch companyId={companyId} onComplete={() => undefined} />}
    </>}
  </section>;
}
