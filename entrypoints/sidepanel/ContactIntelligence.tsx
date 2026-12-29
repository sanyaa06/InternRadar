import { useEffect, useState, type FormEvent } from 'react';
import type { Application, ApplicationDraft } from '@/src/types/application';
import { applicationIndicators } from '@/src/storage/applicationViews';
import { applicationLink } from '@/src/storage/applications';
import { matchingContactApplications, withOutreachContacts, type ProfessionalOutreachContact } from '@/src/storage/contactOutreach';
import { ComposeEmailButton } from './OutreachComposer';

interface Contact extends ProfessionalOutreachContact {
  role_status: string; score: number; reasons: string[]; freshness: string; last_checked: string;
  saved: boolean; notes: string; outreach: string; missing: string[]; outreach_angle: string;
  user_corrections: Record<string, unknown>;
  evidence: { url: string | null; quote: string; title: string; status: string; published?: string }[];
}
interface Channel { organization?: string; relationship_source?: string; id: string; kind: string; value: string; url: string; quote: string }
interface Run { profile_candidates?: { url: string; source: string; title: string }[];
  id: string; kind: 'analysis' | 'discovery'; progress: string; status: string; completed?: string; sources: string[];
  errors: string[]; contacts_found: number; cache_hits: number; ai_requests: number;
  pages_retrieved?: number; emails_extracted?: number; emails_accepted?: number; emails_rejected?: number;
  email_rejections?: string[]; missing?: string[];
  recommendations: { contact_id: string; text: string }[];
  grounding?: { credits: number; queries: { query: string; status: string }[]; website?: string };
}
interface ContactResponse { contacts: Contact[]; channels: Channel[]; latest_run: Run | null; latest_analysis: Run | null;
  grounding?: {available: boolean; contact_limit: number; email_limit: number; extended_limit: number; official_website?: string} }
interface ProfilePreview { profile: { research_excerpt: string }; excerpt_hash: string }
interface Provider { provider: string; available: boolean }

async function api<T>(path: string, method = 'GET', payload?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:8000/api/v1${path}`, {
    method, signal: AbortSignal.timeout(8000),
    ...(payload === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof result?.detail === 'string' ? result.detail : 'Check the contact fields or backend configuration.');
  return result;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : 'Contact request failed.';
const profileFor = (contact: Contact | undefined, domain: string) => contact?.profiles.find(url => {
  const safe = applicationLink(url);
  return safe && new URL(safe).hostname.replace(/^www\./, '') === domain;
}) ?? '';

function SourceLink({ url, label }: { url?: string | null; label: string }) {
  const href = applicationLink(url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : null;
}

export function ContactIntelligence({ draft, records, onTrack, initiallyOpen = false, authorLead }: {
  initiallyOpen?: boolean;
  authorLead?: { name: string; linkedin?: string };
  draft: ApplicationDraft & { startupId: string }; records: Application[]; onTrack: (draft: ApplicationDraft) => void;
}) {
  const companyId = draft.startupId;
  const base = `/discovery/companies/${companyId}/contacts`;
  const [data, setData] = useState<ContactResponse>();
  const [run, setRun] = useState<Run>();
  const [analysisRun, setAnalysisRun] = useState<Run>();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(initiallyOpen);
  const [officialPages, setOfficialPages] = useState(true);
  const [webSearch, setWebSearch] = useState(false);
  const [emailOnly, setEmailOnly] = useState(false);
  const [extended, setExtended] = useState(false);
  const [useTracker, setUseTracker] = useState(false);
  const [savedOnly, setSavedOnly] = useState(false);
  const [editor, setEditor] = useState<Contact | 'new'>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [merge, setMerge] = useState<string>();
  const [selection, setSelection] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [approved, setApproved] = useState(false);
  const [profile, setProfile] = useState<ProfilePreview>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [provider, setProvider] = useState('auto');

  useEffect(() => {
    if (!open) return;
    let active = true;
    void api<ContactResponse>(base).then(result => {
      if (!active) return;
      setData(result);
      if (result.latest_run?.status === 'running') setRun(result.latest_run);
      if (result.latest_analysis?.status === 'running') setAnalysisRun(result.latest_analysis);
    }).catch(caught => { if (active) setError(errorText(caught)); });
    return () => { active = false; };
  }, [base, open]);

  useEffect(() => {
    if (!analysisOpen) return;
    let active = true;
    void Promise.all([api<ProfilePreview>('/profile'), api<Provider[]>('/ai/providers')]).then(([value, available]) => {
      if (active) { setProfile(value); setProviders(available); }
    }).catch(caught => { if (active) setError(errorText(caught)); });
    return () => { active = false; };
  }, [analysisOpen]);

  const pending = [run, analysisRun].filter((value): value is Run => value?.status === 'running');
  const pendingIds = pending.map(value => value.id).join(',');
  useEffect(() => {
    if (!pendingIds || !open) return;
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const results = await Promise.all(pendingIds.split(',').map(id => api<Run>(`/discovery/contact-runs/${id}`)));
        const refreshed = results.some(result => result.status !== 'running') ? await api<ContactResponse>(base) : undefined;
        if (!active) return;
        if (refreshed) setData(refreshed);
        for (const result of results) {
          if (result.kind === 'analysis') setAnalysisRun(result);
          else setRun(result);
        }
        if (results.some(result => result.status === 'running')) timer = window.setTimeout(poll, 1500);
      } catch (caught) {
        if (active) { setError(errorText(caught)); timer = window.setTimeout(poll, 2500); }
      }
    };
    timer = window.setTimeout(poll, 900);
    return () => { active = false; window.clearTimeout(timer); };
  }, [base, open, pendingIds]);

  const runAction = async (work: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('');
    try { await work(); }
    catch (caught) { setError(errorText(caught)); }
    finally { setBusy(false); }
  };
  const refresh = async () => setData(await api<ContactResponse>(base));
  const copy = (value: string) => void navigator.clipboard.writeText(value)
    .then(() => setNotice('Email copied.'), () => setError('Could not copy the email.'));
  const startDiscovery = (refreshContacts: boolean, targetAuthor?: string) => runAction(async () => {
    const tracker_contacts = useTracker ? records.filter(record => record.startupId === companyId)
      .flatMap(record => record.contacts).filter(item => item.name).slice(0, 20)
      .map(item => {
        const href = applicationLink(item.profileUrl);
        const profileUrl = href ? new URL(href) : undefined;
        const host = profileUrl?.hostname.replace(/^www\./, '');
        return { name: item.name, title: item.title ?? '',
          email: item.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.email) ? item.email : '',
          linkedin: host === 'linkedin.com' && /^\/in\/[a-z0-9%_-]+\/?$/i.test(profileUrl!.pathname) ? href : '',
          github: host === 'github.com' && /^\/[a-z0-9-]+\/?$/i.test(profileUrl!.pathname) ? href : '' };
      }) : [];
    setRun(await api<Run>(base + '/discover', 'POST', { official_pages: targetAuthor ? false : officialPages,
      target_author: targetAuthor,
      web_search: webSearch && !emailOnly && !extended, email_only: emailOnly,
      extended, refresh: refreshContacts, tracker_contacts: authorLead ? [authorLead, ...tracker_contacts].slice(0, 20) : tracker_contacts }));
  });
  function saveContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    void runAction(async () => {
      if (editor === 'new') await api(base, 'POST', values);
      else if (editor) {
        if (values.email === (editor.emails[0] ?? '')) delete values.email;
        if (values.linkedin === profileFor(editor, 'linkedin.com') && values.github === profileFor(editor, 'github.com')) {
          delete values.linkedin; delete values.github;
        }
        await api(`/discovery/contacts/${editor.id}`, 'PATCH', values);
      }
      setEditor(undefined);
      await refresh();
    });
  }

  const contacts = data?.contacts ?? [];
  const outreachPenalty = (contact: Contact) => contact.outreach === 'Not contacted' &&
    matchingContactApplications(records, contact).some(record => record.lastContactDate || record.firstOutreachDate ||
      applicationIndicators(record).awaiting || record.activity.some(event => event.type === 'Outreach sent')) ? 12 : 0;
  const visible = contacts.filter(contact => !savedOnly || contact.saved)
    .sort((a, b) => (b.score - outreachPenalty(b)) - (a.score - outreachPenalty(a)));
  const recent = run ?? data?.latest_run;
  const analysis = analysisRun ?? data?.latest_analysis;
  const editing = editor === 'new' ? undefined : editor;
  const first = visible.find(contact => contact.role_status !== 'Historical');
  const allowed = providers.some(item => item.available && (provider === 'auto' || item.provider === provider));

  return <details className="discovery-form" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Contact intelligence</summary>
    {!open ? null : <div className="discovery-form">
      <label><input type="checkbox" checked={officialPages} onChange={event => setOfficialPages(event.target.checked)} /> Check permitted official company pages</label>
      <label><input type="checkbox" checked={webSearch} disabled={!data?.grounding?.available}
        onChange={event => { setWebSearch(event.target.checked); if (event.target.checked) { setEmailOnly(false); setExtended(false); } }} /> Search public web sources for people and emails</label>
      <label><input type="checkbox" checked={emailOnly} disabled={!data?.grounding?.available}
        onChange={event => { setEmailOnly(event.target.checked); if (event.target.checked) { setWebSearch(false); setExtended(false); } }} /> Find email addresses only</label>
      <label><input type="checkbox" checked={extended} disabled={!data?.grounding?.available}
        onChange={event => { setExtended(event.target.checked); if (event.target.checked) { setWebSearch(false); setEmailOnly(false); } }} /> Extended contact search</label>
      <p>{data?.grounding?.available
        ? `Up to ${extended ? data.grounding.extended_limit : emailOnly ? data.grounding.email_limit : webSearch ? data.grounding.contact_limit : 0} Tavily credits · 0 AI requests`
        : 'Public web search requires a confirmed free-only Tavily key. Standard contact discovery uses 0 AI requests.'}</p>
      <label><input type="checkbox" checked={useTracker} onChange={event => setUseTracker(event.target.checked)} /> Reuse my linked Tracker contacts</label>
      <div className="tracker-actions">
        <button className="primary-button" disabled={busy || recent?.status === 'running'} onClick={() => void startDiscovery(false)}>{emailOnly ? 'Find email addresses' : extended ? 'Find people and emails · extended' : 'Find people and emails'}</button>
        {recent && <button className="secondary-button" disabled={busy || recent.status === 'running'} onClick={() => void startDiscovery(true)}>Refresh contacts</button>}
        <button className="secondary-button" onClick={() => setEditor('new')}>Add contact</button>
      </div>
      {recent && <p aria-live="polite">{recent.progress} · {recent.contacts_found} contacts</p>}
      {authorLead && <button className="secondary-button" disabled={busy || !data?.grounding?.available}
        onClick={() => void startDiscovery(false, authorLead.name)}>Find {authorLead.name}’s profile · up to 1 credit</button>}
      {!!recent?.profile_candidates?.length && <section aria-label="Possible profiles">
        <p>Review these possible matches before using a profile.</p>
        {recent.profile_candidates.map(item => <p key={item.url}><SourceLink url={item.url} label={item.title} /></p>)}
      </section>}
      {recent && <details><summary>Contact discovery diagnostics</summary>
        <p>{recent.sources.length} sources · {recent.cache_hits} cache hits · {recent.grounding?.credits ?? 0} Tavily credits</p>
        {recent.grounding?.queries.map(item => <p key={item.query}>{item.query} · {item.status}</p>)}
        {recent.sources.map(source => <p key={source}><SourceLink url={source} label={source} /></p>)}
        {recent.errors.map(message => <p key={message}>{message}</p>)}
      </details>}
      {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
      {editor && <form className="discovery-form" onSubmit={saveContact} key={editing?.id ?? 'new'}>
        <h4>{editing ? 'Edit contact' : 'Add professional contact'}</h4>
        <label>Name<input name="name" defaultValue={editing?.name} required maxLength={120} /></label>
        <label>Professional role<input name="title" defaultValue={editing?.title} maxLength={180} /></label>
        <label>Published professional email<input name="email" type="email" defaultValue={editing?.emails[0]} /></label>
        <label>LinkedIn profile URL<input name="linkedin" type="url" defaultValue={profileFor(editing, 'linkedin.com')} /></label>
        <label>GitHub profile URL<input name="github" type="url" defaultValue={profileFor(editing, 'github.com')} /></label>
        <label>User-supplied source<input name="source" defaultValue={String(editing?.user_corrections.source ?? '')} maxLength={500} /></label>
        <label>Notes<textarea name="notes" defaultValue={editing?.notes} maxLength={6000} /></label>
        {editing && <label>Role status<select name="role_status" defaultValue={editing.role_status}>
          {['Unconfirmed', 'Current as sourced', 'Historical', 'User confirmed current'].map(value => <option key={value}>{value}</option>)}
        </select></label>}
        {editing && <label>Outreach status<select name="outreach" defaultValue={editing.outreach}>
          {['Not contacted', 'Contacted', 'Replied'].map(value => <option key={value}>{value}</option>)}
        </select></label>}
        <div className="tracker-actions"><button className="primary-button" disabled={busy}>Save contact</button>
          <button type="button" className="secondary-button" onClick={() => setEditor(undefined)}>Cancel</button></div>
      </form>}
      {!!data?.channels.length && <section><h4>Company contact channels</h4>
        {data.channels.map(channel => <p key={channel.id}>{channel.organization && `Alternative via ${channel.organization} · `}{channel.kind} · {applicationLink(channel.value) ?
          <SourceLink url={channel.value} label="Open official page" /> : <>{channel.value} <button className="secondary-button" onClick={() => copy(channel.value)}>Copy</button></>}
          {' · '}<SourceLink url={channel.url} label="Source" /></p>)}
      </section>}
      {data && !contacts.length && <p>No professional contacts found in available sources.</p>}
      {!!contacts.length && <label><input type="checkbox" checked={savedOnly} onChange={event => setSavedOnly(event.target.checked)} /> Saved contacts only</label>}
      {!!selection.length && <button className="primary-button" onClick={() => onTrack(withOutreachContacts(draft, contacts.filter(item => selection.includes(item.id))))}>Track outreach to selected ({selection.length})</button>}
      {visible.map(contact => {
        const tracked = matchingContactApplications(records, contact);
        return <article className="contact-row" key={contact.id}>
          <h4>{contact.name}</h4>
          <p>{contact.title || 'Role unconfirmed'} · {draft.company} · {contact.role_status}</p>
          <p>{contact === first ? 'Recommended first contact · ' : ''}Outreach relevance {Math.max(0, contact.score - outreachPenalty(contact))}/100 · {contact.freshness}</p>
          {contact.emails.length ? <p>{contact.emails.join(' · ')}</p> : <p className="muted">No published email</p>}
          {contact.profiles.map(url => <p key={url}><SourceLink url={url} label={contact.origin === 'Captured hiring-post author' ? 'Open captured profile' : 'Open professional profile'} /></p>)}
          {!contact.profiles.length && <button className="secondary-button" disabled={busy || !data?.grounding?.available}
            onClick={() => void startDiscovery(false, contact.name)}>Find professional profile · up to 1 credit</button>}
          <ComposeEmailButton label={contact.emails.length ? 'Compose email' : 'Draft email · recipient needed'}
            context={{ company: draft.company, companyId: draft.startupId, startupId: draft.startupId, role: draft.role, contact: contact.name, contactRole: contact.title, recipients: contact.emails, purpose: 'Speculative outreach' }} />
          <details><summary>Contact evidence and actions</summary>
          <p>{contact.reasons.join(' · ')}</p>
          {outreachPenalty(contact) > 0 && <p>Previous outreach in Tracker lowers this contact’s priority.</p>}
          <p>{contact.outreach}{tracked.length ? ` · ${tracked.length} tracked (${tracked.map(item => item.status).join(', ')})` : ''}</p>
          {contact.notes && <p>{contact.notes}</p>}
          <p>{contact.outreach_angle}</p>
          {contact.emails.length ? contact.emails.map(email => <p key={email}>{email} <button className="secondary-button" onClick={() => copy(email)}>Copy</button></p>) : <p>Email not found in available sources.</p>}
          {contact.profiles.map(url => <p key={url}><SourceLink url={url} label={`${'profiles' in contact.user_corrections ? 'User-supplied' : 'Source-backed'} professional profile`} /></p>)}
          {!contact.profiles.some(url => url.includes('linkedin.com/in/')) && <SourceLink label="Search LinkedIn manually"
            url={`https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${contact.name} ${draft.company}`)}`} />}
          <details><summary>Supporting evidence</summary>
            <p>{contact.origin} · Checked {new Date(contact.last_checked).toLocaleDateString()}</p>
            {!!Object.keys(contact.user_corrections).length && <p>Includes user-supplied or corrected details.</p>}
            {contact.evidence.map((entry, index) => <div key={index}><blockquote>{entry.quote}</blockquote>
              <SourceLink url={entry.url} label="Evidence source" /></div>)}
            {contact.missing.length > 0 && <p>Missing · {contact.missing.join(', ')}</p>}
          </details>
          <div className="tracker-actions">
            <button className="secondary-button" disabled={busy} onClick={() => void runAction(async () => {
              await api(`/discovery/contacts/${contact.id}/save`, 'POST', { enabled: !contact.saved }); await refresh();
            })}>{contact.saved ? 'Unsave' : 'Save contact'}</button>
            <button className="secondary-button" onClick={() => setEditor(contact)}>Edit contact</button>
            <button className="primary-button" onClick={() => onTrack(withOutreachContacts(draft, [contact]))}>Track outreach</button>
            {contacts.length > 1 && <button className="secondary-button" onClick={() => setMerge(merge === contact.id ? undefined : contact.id)}>Merge duplicate</button>}
            <button className="secondary-button" disabled={busy} onClick={() => {
              if (confirmDelete !== contact.id) { setConfirmDelete(contact.id); return; }
              void runAction(async () => {
                await api(`/discovery/contacts/${contact.id}`, 'DELETE'); setConfirmDelete(undefined);
                if (editing?.id === contact.id) setEditor(undefined);
                setSelection(previous => previous.filter(id => id !== contact.id)); await refresh();
              });
            }}>{confirmDelete === contact.id ? 'Confirm removal' : 'Remove contact'}</button>
          </div>
          {merge === contact.id && <form onSubmit={event => {
            event.preventDefault();
            const duplicate = new FormData(event.currentTarget).get('duplicate');
            if (duplicate) void runAction(async () => {
              await api(`/discovery/contacts/${contact.id}/merge`, 'POST', { duplicate_id: duplicate });
              setMerge(undefined); setSelection(previous => previous.filter(id => id !== duplicate)); await refresh();
            });
          }}><label>Merge into {contact.name}<select name="duplicate" required defaultValue=""><option value="">Select duplicate</option>
            {contacts.filter(item => item.id !== contact.id).map(item => <option key={item.id} value={item.id}>{item.name} · {item.title || 'Role unconfirmed'}</option>)}
          </select></label><button className="secondary-button" disabled={busy}>Confirm merge</button></form>}
          <label><input type="checkbox" checked={selection.includes(contact.id)} onChange={event =>
            setSelection(previous => event.target.checked ? [...previous, contact.id] : previous.filter(id => id !== contact.id))} /> Select for shared outreach</label>
          </details>
        </article>
      })}
      {!!contacts.length && <details onToggle={event => setAnalysisOpen(event.currentTarget.open)}>
        <summary>Optional AI contact analysis</summary>
        <p>Analyze published roles using one successful generation at most and the existing research budget.</p>
        <label>Provider<select value={provider} onChange={event => setProvider(event.target.value)}>
          <option value="auto">Automatic</option>{providers.map(item => <option key={item.provider} value={item.provider} disabled={!item.available}>{item.provider}</option>)}
        </select></label>
        {profile?.profile.research_excerpt.trim() && <><blockquote>{profile.profile.research_excerpt}</blockquote>
          <label><input type="checkbox" checked={approved} onChange={event => setApproved(event.target.checked)} /> Share this excerpt for this analysis</label></>}
        <button className="secondary-button" disabled={!allowed || busy || analysis?.status === 'running'} onClick={() => void runAction(async () => {
          setAnalysisRun(await api<Run>(base + '/analyze', 'POST', {
            provider, share_profile: approved, expected_profile_hash: approved ? profile?.excerpt_hash : undefined,
          }));
        })}>Analyze contact relevance</button>
        {analysis && <p aria-live="polite">{analysis.progress} · {analysis.ai_requests} attempts · {analysis.cache_hits} cache hits</p>}
        {analysis?.errors.map(message => <p key={message}>{message}</p>)}
        {analysis?.recommendations.map((item, index) => <p key={index}><strong>Recommendation · </strong>
          {contacts.find(contact => contact.id === item.contact_id)?.name ?? 'Previously saved contact'} · {item.text}</p>)}
      </details>}
    </div>}
  </details>;
}
