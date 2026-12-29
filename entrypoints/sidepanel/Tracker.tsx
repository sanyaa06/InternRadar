import { PanelDialog } from './PanelDialog';
import { ComposeEmailButton } from './OutreachComposer';
import { useEffect, useState, type FormEvent } from 'react';
import { APPLICATION_METHODS, APPLICATION_SOURCES, APPLICATION_STATUSES, CONTACT_TYPES, MANUAL_ACTIVITIES, PRIORITIES, type Application, type ApplicationContact, type ApplicationDraft } from '@/src/types/application';
import type { Opportunity } from '@/src/types/opportunity';
import { applications, APPLICATION_STORAGE_KEY, applicationLink, blankApplication, DuplicateApplicationError } from '@/src/storage/applications';
import { addDays, applicationIndicators, filterApplications, fromOpportunity, localDate, type ApplicationFilters } from '@/src/storage/applicationViews';
import { DataTable } from '@/src/ui/Primitives';
import { gmailMessages, outreachDrafts, type GmailMessage, type OutreachDraft } from '@/src/storage/outreach';
import { observeResume } from '@/src/storage/resume';

const categories = ['Internship', 'Job', 'Cold outreach', 'Referral', 'Other'] as const;
const statusOptions = APPLICATION_STATUSES.map(value => <option key={value}>{value}</option>);
const textFields = [
  ['company', 'Company'], ['role', 'Role or area of interest'], ['companyType', 'Company type'],
  ['jobReferenceId', 'Job reference ID'], ['location', 'Location'], ['workMode', 'Work mode'],
  ['compensation', 'Stipend or salary'], ['applicationUrl', 'Application URL'], ['originalUrl', 'Original post URL'],
  ['companyWebsite', 'Company website'],
] as const;
const dateFields = [
  ['submittedDate', 'Submitted'], ['firstOutreachDate', 'First outreach'], ['lastContactDate', 'Last contact'],
  ['followUpDate', 'Follow-up'], ['deadline', 'Application deadline'], ['assessmentDeadline', 'Assessment deadline'],
  ['interviewAt', 'Interview time'],
] as const;

export function useApplications() {
  const [records, setRecords] = useState<Application[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const result = await applications.list();
        if (active && request === generation) { setRecords(result); setError(''); }
      } catch (caught) {
        if (active && request === generation) setError(errorText(caught));
      } finally {
        if (active && request === generation) setLoading(false);
      }
    };
    const listener = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && APPLICATION_STORAGE_KEY in changes) void refresh();
    };
    browser.storage.onChanged.addListener(listener);
    void refresh();
    return () => { active = false; browser.storage.onChanged.removeListener(listener); };
  }, []);
  return { records, error, loading };
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Could not save the application.';
}

export function Tracker({ records, opportunities, loading, storageError, applicationId, onSelect }: {
  records: Application[]; opportunities: Opportunity[]; loading: boolean; storageError: string;
  applicationId?: string; onSelect?: (id?: string) => void;
}) {
  const [filters, setFilters] = useState<ApplicationFilters>({ archive: 'active', sort: 'updated' });
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  const [clock, setClock] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setClock(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const record = records.find(item => item.id === (onSelect ? applicationId : selected));
  const show = (id?: string) => onSelect ? onSelect(id) : setSelected(id);
  const shown = filterApplications(records, filters, clock);
  const companyTypes = [...new Set(records.flatMap(item => item.companyType ?? []))].sort();
  const setFilter = <K extends keyof ApplicationFilters>(key: K, value: ApplicationFilters[K]) =>
    setFilters(previous => ({ ...previous, [key]: value }));
  return <section className="tracker">
    <div className="section-heading"><h2>Applications</h2><button className="primary-button" onClick={() => setAdding(true)}>Add application</button></div>
    {(error || storageError) && <p role="alert">{error || storageError}</p>}
    <label className="search-box"><input aria-label="Search applications" placeholder="Company, role, contacts, notes, tags" value={filters.query ?? ''} onChange={event => setFilter('query', event.target.value)} /></label>
    <details><summary>Filters and sorting</summary><div className="tracker-filters">
      {([['status', 'Status', APPLICATION_STATUSES], ['method', 'Method', APPLICATION_METHODS],
        ['companyType', 'Company type', companyTypes], ['priority', 'Priority', PRIORITIES]] as const).map(([key, label, options]) =>
        <label key={key}>{label}<select value={filters[key] ?? ''} onChange={event => setFilter(key, event.target.value)}>
          <option value="">All</option>{options.map(value => <option key={value}>{value}</option>)}</select></label>)}
      <label>Show<select value={filters.archive} onChange={event => setFilter('archive', event.target.value as ApplicationFilters['archive'])}><option value="active">Unarchived</option><option value="archived">Archived</option><option value="all">All records</option></select></label>
      <label>Sort<select value={filters.sort} onChange={event => setFilter('sort', event.target.value as ApplicationFilters['sort'])}>
        <option value="updated">Recently updated</option><option value="applied">Recently applied</option><option value="company">Company name</option>
        <option value="follow-up">Follow-up date</option><option value="deadline">Application deadline</option><option value="priority">Priority</option>
      </select></label>
      <label><input type="checkbox" checked={!!filters.due} onChange={event => setFilter('due', event.target.checked)} /> Follow-up due</label>
      <label><input type="checkbox" checked={!!filters.deadline} onChange={event => setFilter('deadline', event.target.checked)} /> Deadline in 7 days</label>
    </div></details>
    <p aria-live="polite">{loading ? 'Loading applications…' : `${shown.length} ${shown.length === 1 ? 'application' : 'applications'}`}</p>
    {!loading && !shown.length && <p className="empty-state">{records.length ? 'No applications match these filters.' : 'Track a saved opportunity or add a manual application.'}</p>}
    {!!shown.length && <DataTable label="Applications" headers={['Company', 'Role', 'Application status', 'Outreach', 'Last activity', 'Follow-up', 'Priority']}>{shown.map(item => {
      const flags = applicationIndicators(item, clock);
      const last = item.activity.at(-1);
      return <tr key={item.id}>
        <td data-label="Company"><button className="text-button" onClick={() => show(item.id)}>{item.company || 'Company not identified'}</button></td>
        <td data-label="Role">{item.role || '—'}</td>
        <td data-label="Status"><select aria-label={`Status for ${item.company || item.role || 'application'}`} value={item.status} onChange={event => {
            setError('');
            void applications.update(item.id, { status: event.target.value as Application['status'] }).catch(caught => setError(errorText(caught)));
          }}>{statusOptions}</select></td>
        <td data-label="Outreach">{item.firstOutreachDate || item.gmailMessageIds?.length ? 'Recorded' : '—'}</td>
        <td data-label="Last activity">{last ? `${last.type} · ${last.timestamp.slice(0, 10)}` : '—'}</td>
        <td data-label="Follow-up">{item.followUpDate ? `${item.followUpDate}${flags.followUpOverdue ? ' · Overdue' : flags.followUpDue ? ' · Due' : ''}` : '—'}</td>
        <td data-label="Priority">{item.priority}</td>
      </tr>;
    })}</DataTable>}
    {adding && <ApplicationEditor records={records} onClose={() => setAdding(false)} />}
    {record && <ApplicationEditor key={record.id} records={records} record={record}
      opportunity={opportunities.find(item => item.id === record.opportunityId)} onClose={() => show()} />}
  </section>;
}

export function ApplicationEditor({ records, opportunity, record, initialDraft, onClose, onCreated }: {
  records: Application[]; opportunity?: Opportunity; record?: Application; initialDraft?: ApplicationDraft; onClose: () => void; onCreated?: () => void;
}) {
  const roles = !record ? opportunity?.structured.roleTitles ?? [] : [];
  const [draft, setDraft] = useState<ApplicationDraft>(() => record ?? initialDraft ?? (opportunity ? fromOpportunity(opportunity) : blankApplication()));
  const [expectedRevision, setRevision] = useState(record?.revision);
  const [selected, setSelected] = useState(() => roles.slice(0, 1).map(role => role.id));
  const [roleEdited, setRoleEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [duplicate, setDuplicate] = useState(false);
  const [notice, setNotice] = useState('');
  const [resumeVersion, setResumeVersion] = useState<string>();
  useEffect(() => {
    if (typeof indexedDB !== 'undefined') return observeResume(value => setResumeVersion(value?.version));
  }, []);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [activity, setActivity] = useState<typeof MANUAL_ACTIVITIES[number]>('Follow-up sent');
  const [activityNote, setActivityNote] = useState('');
  const patch = (values: Partial<ApplicationDraft>) => { setDraft(previous => ({ ...previous, ...values })); setDuplicate(false); };
  const editContact = (index: number, update: Partial<ApplicationContact>) =>
    patch({ contacts: draft.contacts.map((contact, i) => i === index ? { ...contact, ...update } : contact) });

  async function operate(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await work(); }
    catch (caught) {
      setDuplicate(caught instanceof DuplicateApplicationError);
      setError(errorText(caught));
    } finally { setBusy(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const allowDuplicate = submitter instanceof HTMLButtonElement && submitter.value === 'allow-duplicate';
    await operate(async () => {
      if (record) { await applications.update(record.id, draft, expectedRevision); onClose(); return; }
      const chosen = roles.filter(role => selected.includes(role.id));
      const entries = chosen.length ? chosen.map(role => ({ ...draft, roleId: role.id, role: chosen.length === 1 && roleEdited ? draft.role : role.title })) : [draft];
      await applications.create(entries, allowDuplicate);
      onClose(); onCreated?.();
    });
  }

  const baseDate = draft.submittedDate || draft.firstOutreachDate;
  const versionLabels = [...new Set(records.flatMap(item => item.resumeVersion ?? []))];
  const sourceUrl = applicationLink(draft.originalUrl);
  const destination = applicationLink(draft.applicationUrl);
  const website = applicationLink(draft.companyWebsite);
  const clipboard = (value: string) => {
    void navigator.clipboard.writeText(value).then(() => setNotice('Email copied.'), () => setError('Could not copy email.'));
  };
  return <PanelDialog titleId="application-editor-title" onDismiss={onClose}>
    <form className="modal application-editor" onSubmit={save}>
      <h2 id="application-editor-title">{record ? draft.company || draft.role || 'Application details' : opportunity || initialDraft?.opportunityId ? 'Track application' : initialDraft?.startupId ? 'Track startup outreach' : 'Add application'}</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <fieldset disabled={busy}>
        {roles.length > 0 && <fieldset><legend>Select advertised roles</legend>
          {roles.map(role => <label key={role.id}><span><input type="checkbox" checked={selected.includes(role.id)} onChange={event => {
            setSelected(previous => event.target.checked ? [...previous, role.id] : previous.filter(id => id !== role.id));
            setRoleEdited(false); setDuplicate(false);
          }} /> {role.title}</span></label>)}
          {!selected.length && <p>Enter a custom role below or leave it blank.</p>}
        </fieldset>}
        <div className="tracker-filters">
          {textFields.slice(0, 2).map(([key, label]) => key !== 'role' || selected.length < 2 ? <label key={key}>{label}<input
            type={key.endsWith('Url') || key === 'companyWebsite' ? 'url' : 'text'}
            value={key === 'role' && !roleEdited && selected.length === 1 ? roles.find(role => role.id === selected[0])?.title ?? '' : draft[key] ?? ''}
            onChange={event => { if (key === 'role') setRoleEdited(true); patch({ [key]: event.target.value }); }} /></label> : null)}
          <label>Contact email<input type="email" value={draft.contacts[0]?.email ?? ''} onChange={event => {
            const email = event.target.value;
            if (draft.contacts.length) editContact(0, { email });
            else patch({ contacts: [{ type: 'Other', email }] });
          }} /></label>
          <label>Priority<select value={draft.priority} onChange={event => patch({ priority: event.target.value as ApplicationDraft['priority'] })}>{PRIORITIES.map(value => <option key={value}>{value}</option>)}</select></label>
        </div>
        <label>Personal notes<textarea value={draft.notes ?? ''} onChange={event => patch({ notes: event.target.value })} /></label>
        <details><summary>Advanced details</summary>
        <div className="tracker-filters">
          {textFields.slice(2).map(([key, label]) => <label key={key}>{label}<input
            type={key.endsWith('Url') || key === 'companyWebsite' ? 'url' : 'text'} value={draft[key] ?? ''}
            onChange={event => patch({ [key]: event.target.value })} /></label>)}
          <label>Category<select value={draft.category} onChange={event => patch({ category: event.target.value as ApplicationDraft['category'] })}>{categories.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Source<select value={draft.source} onChange={event => patch({ source: event.target.value as ApplicationDraft['source'] })}>{APPLICATION_SOURCES.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Method<select value={draft.method ?? ''} onChange={event => patch({ method: (event.target.value || undefined) as ApplicationDraft['method'] })}><option value="">Unspecified</option>{APPLICATION_METHODS.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Status<select value={draft.status} onChange={event => patch({ status: event.target.value as Application['status'] })}>{statusOptions}</select></label>
          <label>Resume version<input list="application-resume-versions" value={draft.resumeVersion ?? ''} onChange={event => patch({ resumeVersion: event.target.value })} /></label>
          {resumeVersion && <button type="button" className="secondary-button" onClick={() => patch({ resumeVersion })}>Use current resume version</button>}
          <datalist id="application-resume-versions">{versionLabels.map(label => <option key={label} value={label} />)}</datalist>
          {dateFields.map(([key, label]) => <label key={key}>{label}<input type={key === 'interviewAt' ? 'datetime-local' : 'date'} value={draft[key] ?? ''} onChange={event => patch({ [key]: event.target.value })} /></label>)}
        </div>
        {baseDate && !draft.followUpDate && <button type="button" className="secondary-button" onClick={() => patch({ followUpDate: addDays(baseDate, 7) })}>Set follow-up 7 days after submission or outreach</button>}
        <label>Application emails <span>(comma separated)</span><input value={draft.emails.join(',')} onChange={event => patch({ emails: event.target.value.split(',') })} /></label>
        <div className="tracker-actions">
          {draft.emails.filter(email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())).map((email, index) =>
            <button type="button" className="secondary-button" key={index} onClick={() => clipboard(email.trim())}>Copy {email.trim()}</button>)}
          {destination && <a href={destination} target="_blank" rel="noreferrer">Open application</a>}
          {sourceUrl && <a href={sourceUrl} target="_blank" rel="noreferrer">Open original post</a>}
          {website && <a href={website} target="_blank" rel="noreferrer">Open company website</a>}
        </div>
        {draft.opportunityId && <details><summary>{opportunity ? 'Saved source opportunity' : 'Source opportunity removed'}</summary>
          {opportunity && <p className="tracker-source">{opportunity.rawText ?? opportunity.text}</p>}
          {!opportunity && <p>The application retains its copied source details.</p>}
        </details>}
        <fieldset><legend>Contacts</legend>
          {draft.contacts.map((contact, index) => <fieldset className="tracker-filters" key={index}><legend>Contact {index + 1}</legend>
            {([['name', 'Name'], ['title', 'Professional title'], ['email', 'Email'], ['profileUrl', 'Professional profile URL'], ['source', 'Source']] as const).map(([key, label]) =>
              <label key={key}>{label}<input type={key === 'email' ? 'email' : key === 'profileUrl' ? 'url' : 'text'} value={contact[key] ?? ''} onChange={event => editContact(index, { [key]: event.target.value })} /></label>)}
            <label>Contact type<select value={contact.type} onChange={event => editContact(index, { type: event.target.value as ApplicationContact['type'] })}>{CONTACT_TYPES.map(value => <option key={value}>{value}</option>)}</select></label>
            {applicationLink(contact.profileUrl) && <a href={applicationLink(contact.profileUrl)} target="_blank" rel="noreferrer">Open profile</a>}
            {contact.email && <button type="button" className="secondary-button" onClick={() => clipboard(contact.email!)}>Copy email</button>}
            <button type="button" className="secondary-button" onClick={() => patch({ contacts: draft.contacts.filter((_, i) => i !== index) })}>Remove contact</button>
          </fieldset>)}
          <button type="button" className="secondary-button" onClick={() => patch({ contacts: [...draft.contacts, { type: 'Other' }] })}>Add contact</button>
        </fieldset>
        <label>Tags <span>(comma separated)</span><input value={draft.tags.join(',')} onChange={event => patch({ tags: event.target.value.split(',') })} /></label>
        </details>
        {record && <details><summary>Application and follow-up history</summary><fieldset>
          <ol className="tracker-history">{[...record.activity].reverse().map(event => <li key={event.id}>
            <strong>{event.type}</strong> <time dateTime={event.timestamp}>{new Date(event.timestamp).toLocaleString()}</time>
            {event.newStatus && <div>{[event.previousStatus, event.newStatus].filter(Boolean).join(' → ')}</div>}
            {event.metadata?.date && <div>{event.metadata.date.replace('T', ' ')}</div>}
            {event.metadata?.note && <div>{event.metadata.note}</div>}
          </li>)}</ol>
          <label>Activity<select value={activity} onChange={event => setActivity(event.target.value as typeof activity)}>{MANUAL_ACTIVITIES.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Activity note<input value={activityNote} onChange={event => setActivityNote(event.target.value)} /></label>
          <div className="tracker-actions">
            <button type="button" className="secondary-button" onClick={() => void operate(async () => {
              const updated = await applications.update(record.id, {}, expectedRevision, { type: activity, note: activityNote });
              setRevision(updated.revision); setActivityNote(''); setNotice('Activity recorded.');
            })}>Record activity</button>
            {draft.followUpDate && <button type="button" className="secondary-button" onClick={() => void operate(async () => {
              const updated = await applications.update(record.id, { followUpDate: undefined, lastContactDate: localDate() }, expectedRevision,
                { type: 'Follow-up sent', note: `Completed scheduled follow-up for ${draft.followUpDate}` });
              setRevision(updated.revision); patch({ followUpDate: undefined, lastContactDate: updated.lastContactDate }); setNotice('Follow-up completed.');
            })}>Complete follow-up</button>}
            <button type="button" className="secondary-button" onClick={() => void operate(async () => {
              const updated = await applications.update(record.id, { archived: !draft.archived }, expectedRevision);
              setRevision(updated.revision); patch({ archived: updated.archived });
            })}>{draft.archived ? 'Restore application' : 'Archive application'}</button>
          </div>
        </fieldset></details>}
        {record && <ApplicationCorrespondence record={record} />}
      </fieldset>
      {confirmDelete && <p role="alert">Permanently delete this application and its activity history?</p>}
      <div className="modal-actions tracker-actions fixed-actions">
        {record && <button type="button" disabled={busy} className="secondary-button" onClick={() => {
          if (!confirmDelete) { setConfirmDelete(true); return; }
          void operate(async () => { await applications.delete(record.id); onClose(); });
        }}>{confirmDelete ? 'Confirm permanent deletion' : 'Delete'}</button>}
        <button type="button" className="secondary-button" onClick={onClose}>{confirmDelete ? 'Close without deleting' : 'Cancel'}</button>
        {duplicate && <button type="submit" value="allow-duplicate" className="secondary-button" disabled={busy}>Create anyway</button>}
        <button type="submit" className="primary-button" disabled={busy}>{record ? 'Save changes' : 'Create application'}</button>
      </div>
    </form>
    <ComposeEmailButton context={{ company: draft.company, role: draft.role, recipients: [...draft.emails, ...draft.contacts.flatMap(contact => contact.email ? [contact.email] : [])], applicationId: record?.id, startupId: draft.startupId, opportunityId: draft.opportunityId, advertised: draft.category === 'Internship',
      applicationConfirmed: Boolean(record?.submittedDate || record?.status === 'Applied'), applicationPlatform: record?.source,
      purpose: record?.submittedDate || record?.status === 'Applied' ? 'Follow-up introduction after applying' : draft.category === 'Internship' ? 'Advertised internship' : 'Speculative outreach' }} />
  </PanelDialog>;
}

function ApplicationCorrespondence({ record }: { record: Application }) {
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<OutreachDraft[]>();
  const [messages, setMessages] = useState<GmailMessage[]>();
  useEffect(() => {
    if (!open) return;
    let active = true;
    void outreachDrafts.list().then(items => {
      if (active) setDrafts(items.filter(item => item.applicationId === record.id ||
        Boolean(record.opportunityId && item.opportunityId === record.opportunityId)));
    }).catch(() => { if (active) setDrafts([]); });
    void gmailMessages('all', 30).then(value => {
      if (active) setMessages(value.items.filter(item => item.application_id === record.id));
    }).catch(() => { if (active) setMessages([]); });
    return () => { active = false; };
  }, [open, record.id, record.opportunityId]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Supplementary outreach and correspondence</summary>
    <p>{record.firstOutreachDate ? `First outreach · ${record.firstOutreachDate}` : 'No first outreach date recorded.'}</p>
    <h4>Drafts</h4>
    {drafts?.length ? <ul>{drafts.map(item => <li key={item.id}>{item.subject || 'Untitled draft'}</li>)}</ul> : <p>{drafts ? 'No linked drafts.' : 'Loading drafts…'}</p>}
    <h4>Cached correspondence</h4>
    {messages?.length ? <ul>{messages.map(item => <li key={item.id}>{item.subject || 'Message'} · {item.classification}</li>)}</ul>
      : <p>{messages ? 'No recent correspondence linked to this application.' : 'Loading correspondence…'}</p>}
  </details>;
}
