import { useEffect, useState } from 'react';
import { Bookmark, CheckSquare2, Compass, Home, Inbox, Radar, Settings, Star, UserRound, Users } from 'lucide-react';
import type { Application } from '@/src/types/application';
import type { Opportunity } from '@/src/types/opportunity';
import { applicationIndicators } from '@/src/storage/applicationViews';
import { gmailMessages, type GmailMessage } from '@/src/storage/outreach';
import { CaptureRows } from '@/src/ui/CaptureRows';
import { Button, CollapsibleSection, DataTable, EmptyState, Input, Pagination, SectionHeader } from '@/src/ui/Primitives';
import type { CompanyTab, Destination, Route } from '@/src/ui/navigation';
import { publicUrl } from '@/src/intelligence/quality';
import { ResearchSettings } from './CompanyResearch';
import { DiscoverySettings } from './Discover';
import { GmailInbox } from './GmailInbox';

const GROUPS = [
  { label: 'Workspace', items: [['Today', Home], ['Discover', Compass], ['Saved', Bookmark], ['Tracker', CheckSquare2], ['Inbox', Inbox]] },
  { label: 'Library', items: [['Watchlist', Star], ['Contacts', Users]] },
  { label: 'Personal', items: [['My profile', UserRound], ['Settings', Settings]] },
] as const;

export function WorkspaceNav({ current, onNavigate }: { current: Destination; onNavigate: (page: Destination) => void }) {
  return <nav className="workspace-nav" aria-label="Workspace navigation">
    <div className="brand-lockup"><Radar size={18} aria-hidden="true" /> InternRadar</div>
    {GROUPS.map(group => <section key={group.label}>
      <h2>{group.label}</h2>
      {group.items.map(([page, Icon]) => <button key={page} aria-current={current === page ? 'page' : undefined}
        onClick={() => onNavigate(page)}><Icon size={16} aria-hidden="true" /><span>{page}</span></button>)}
    </section>)}
  </nav>;
}

async function readLocal<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`http://127.0.0.1:8000/api/v1${path}`, { signal: signal ?? AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Local records are unavailable. Check the backend connection.');
  return response.json() as Promise<T>;
}

function useLocalQuery<T>(path: string) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void readLocal<T>(path, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
        .then(data => { if (!controller.signal.aborted && current === revision) setResult({ path, data }); })
        .catch(() => { if (!controller.signal.aborted && current === revision) setResult({ path, error: 'Local records are unavailable. Check the backend connection.' }); });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); };
  }, [path]);
  return result?.path === path ? result : undefined;
}

interface CompanyRow { id: string; name: string; location?: string; industry?: string }
interface PendingRun { id: string; company: string; role?: string; url: string; status: string }

export function Today({ opportunities, records, onNavigate, pendingCapture }: {
  opportunities: Opportunity[]; records: Application[]; onNavigate: (route: Route) => void; pendingCapture: boolean;
}) {
  const recent = useLocalQuery<{ items: CompanyRow[] }>('/discovery/companies?sort=recent&limit=3');
  const watchlist = useLocalQuery<{ items: CompanyRow[] }>('/discovery/companies?watchlist=true&limit=3');
  const investigations = useLocalQuery<PendingRun[]>('/investigations/pending');
  const [mail, setMail] = useState<GmailMessage[]>();
  useEffect(() => {
    let active = true;
    void gmailMessages('action', 3).then(value => { if (active) setMail(value.items); }).catch(() => { if (active) setMail([]); });
    return () => { active = false; };
  }, []);
  const followUpsDue = records.filter(record => applicationIndicators(record).followUpDue).length;
  const attention = records.flatMap(record => {
    const status = applicationIndicators(record);
    return status.followUpDue || status.upcomingDeadline || status.deadlineOverdue || status.assessment || status.interview
      ? [{ record, label: status.followUpOverdue ? 'Follow-up overdue' : status.followUpDue ? 'Follow-up due'
        : status.deadlineOverdue ? 'Deadline overdue' : status.assessment ? 'Assessment scheduled' : status.interview ? 'Interview scheduled' : 'Deadline approaching' }]
      : [];
  }).slice(0, 6);
  const shortlisted = records.filter(record => !record.archived && record.status === 'Shortlisted').slice(0, 3);
  const companyList = (items: CompanyRow[] | undefined, empty: string, error?: string) =>
    items?.length ? <ul className="compact-list">{items.map(company => <li key={company.id}>
      <button className="compact-row" onClick={() => onNavigate({ page: 'Discover', company: company.id })}>
        <span className="row-summary"><strong>{company.name}</strong><span>{[company.industry, company.location].filter(Boolean).join(' · ')}</span></span>
      </button>
    </li>)}</ul> : <EmptyState>{error ?? (items ? empty : 'Loading companies…')}</EmptyState>;
  return <div className="today-grid">
    <section>
      <SectionHeader title={followUpsDue ? `Follow-ups due · ${followUpsDue}` : "Requires attention"}><button className="text-button" onClick={() => onNavigate({ page: 'Tracker' })}>Open Tracker</button></SectionHeader>
      {attention.length ? <ul className="compact-list">{attention.map(({ record, label }) => <li key={record.id}>
        <button className="compact-row" onClick={() => onNavigate({ page: 'Tracker', application: record.id })}>
          <span className="row-summary"><strong>{record.company || record.role || 'Application'}</strong><span>{label} · {record.role}</span></span>
        </button>
      </li>)}</ul> : <EmptyState>No follow-ups or deadlines need attention.</EmptyState>}
    </section>
    <section>
      <SectionHeader title="Recent captures"><button className="text-button" onClick={() => onNavigate({ page: 'Saved' })}>View all</button></SectionHeader>
      {pendingCapture && <Button onClick={() => onNavigate({ page: 'Radar' })}>Review pending capture</Button>}
      {opportunities.length ? <CaptureRows recent items={opportunities} onOpen={opportunity => onNavigate({ page: 'Saved', opportunity })} />
        : <EmptyState>No saved captures.</EmptyState>}
    </section>
    <section>
      <SectionHeader title="Recent discoveries"><button className="text-button" onClick={() => onNavigate({ page: 'Discover' })}>Explore companies</button></SectionHeader>
      {companyList(recent?.data?.items, 'No companies discovered yet.', recent?.error)}
    </section>
    <section>
      <SectionHeader title="Watchlist activity"><button className="text-button" onClick={() => onNavigate({ page: 'Watchlist' })}>View all</button></SectionHeader>
      {companyList(watchlist?.data?.items, 'No companies on your watchlist.', watchlist?.error)}
    </section>
    <section>
      <SectionHeader title="Shortlisted applications"><button className="text-button" onClick={() => onNavigate({ page: 'Tracker' })}>View Tracker</button></SectionHeader>
      {shortlisted.length ? <ul className="compact-list">{shortlisted.map(record => <li key={record.id}>
        <button className="compact-row" onClick={() => onNavigate({ page: 'Tracker', application: record.id })}>
          <span className="row-summary"><strong>{record.company || 'Application'}</strong><span>{record.role || 'Role unspecified'}</span></span>
        </button>
      </li>)}</ul> : <EmptyState>No shortlisted applications.</EmptyState>}
    </section>
    <section>
      <SectionHeader title="Recruitment correspondence"><button className="text-button" onClick={() => onNavigate({ page: 'Inbox' })}>Open Inbox</button></SectionHeader>
      {mail?.length ? <ul className="compact-list">{mail.map(message => <li key={message.id}>
        <button className="compact-row" onClick={() => onNavigate({ page: 'Inbox' })}>
          <span className="row-summary"><strong>{message.subject || 'Message'}</strong><span>{[message.company, message.classification].filter(Boolean).join(' · ')}</span></span>
        </button>
      </li>)}</ul> : <EmptyState>{mail ? 'No cached correspondence requires action.' : 'Checking cached correspondence…'}</EmptyState>}
    </section>
    <section>
      <SectionHeader title="Pending investigations" />
      {investigations?.data?.length ? <ul className="compact-list">{investigations.data.map(run => <li key={run.id}>
        <button className="compact-row" onClick={() => onNavigate({ page: 'Radar', listing: run.url })}>
          <span className="row-summary"><strong>{run.company}</strong><span>{[run.role, run.status.replaceAll('_', ' ')].filter(Boolean).join(' · ')}</span></span>
        </button>
      </li>)}</ul> : <EmptyState>{investigations?.error ?? (investigations ? 'No pending investigations.' : 'Loading investigations…')}</EmptyState>}
    </section>
  </div>;
}

interface LibraryEntry {
  company_id: string;
  company: string;
  kind: 'person' | 'channel';
  data: { id?: string; name?: string; title?: string; emails?: string[]; kind?: string; value?: string; url?: string;
    outreach?: string; evidence?: { url?: string }[] };
}

export function ContactsLibrary({ onCompany }: { onCompany: (id: string, tab: CompanyTab) => void }) {
  const [company, setCompany] = useState('');
  const [role, setRole] = useState('');
  const [page, setPage] = useState(0);
  const response = useLocalQuery<{ items: LibraryEntry[]; total: number }>(`/discovery/contacts/library?${new URLSearchParams({ company, role, offset: String(page * 30) })}`);
  const items = response?.data?.items ?? [];
  const groups = [
    ['Professional contacts', items.filter(item => item.kind === 'person')],
    ['Recruitment channels', items.filter(item => item.kind === 'channel' && /recruitment|careers/i.test(item.data.kind ?? ''))],
    ['Other company channels', items.filter(item => item.kind === 'channel' && !/recruitment|careers/i.test(item.data.kind ?? ''))],
  ] as const;
  return <section>
    <div className="tracker-filters">
      <Input label="Company" value={company} onChange={event => { setCompany(event.target.value); setPage(0); }} />
      <Input label="Role or channel type" value={role} onChange={event => { setRole(event.target.value); setPage(0); }} />
    </div>
    {!items.length && <EmptyState>{response?.error ?? (response ? 'No contacts match these filters.' : 'Loading contacts…')}</EmptyState>}
    {groups.map(([label, rows]) => rows.length > 0 && <section key={label}>
      <SectionHeader title={label} />
      <DataTable headers={['Name or channel', 'Company', 'Role', 'Published email', 'Outreach', 'Source']} label={label}>
        {rows.map(({ company_id, company: name, kind, data }, index) => {
          const source = publicUrl(data.url ?? data.evidence?.find(item => item.url)?.url ?? '');
          return <tr key={data.id ?? `${company_id}-${index}`}>
            <td><button className="text-button" onClick={() => onCompany(company_id, 'Contacts')}>{data.name ?? data.kind ?? 'Company channel'}</button></td>
            <td data-label="Company">{name}</td><td data-label="Role">{data.title || data.kind || '—'}</td>
            <td data-label="Published channel">{kind === 'person' ? data.emails?.join(', ') || '—' : data.value || '—'}</td>
            <td data-label="Outreach">{data.outreach ?? '—'}</td><td data-label="Source">{source ? <a href={source} target="_blank" rel="noreferrer">Evidence</a> : '—'}</td>
          </tr>;
        })}
      </DataTable>
    </section>)}
    <Pagination page={page} total={response?.data?.total ?? 0} size={30} onChange={setPage} />
  </section>;
}

export function WorkspaceSettings({ profileOnly, records, backendStatus, automaticAI, onAutomaticAI }: {
  profileOnly: boolean; records: Application[]; backendStatus: string; automaticAI: boolean; onAutomaticAI: (enabled: boolean) => void;
}) {
  return profileOnly ? <ResearchSettings mode="profile" onProfileSaved={() => undefined} /> : <div className="settings-stack">
    <CollapsibleSection title="Backend health"><p>Local backend · {backendStatus}</p></CollapsibleSection>
    <ResearchSettings mode="providers" onProfileSaved={() => undefined} />
    <DiscoverySettings />
    <CollapsibleSection title="Gmail connection" lazy><GmailInbox records={records} settingsOnly /></CollapsibleSection>
    <CollapsibleSection title="Capture preferences">
      <label><input type="checkbox" checked={automaticAI} onChange={event => onAutomaticAI(event.target.checked)} /> Automatic AI enrichment for LinkedIn captures</label>
    </CollapsibleSection>
    <CollapsibleSection title="Data management"><p>Captures, drafts and applications are stored in Chrome. Research and contacts are stored in the local backend.</p></CollapsibleSection>
    <CollapsibleSection title="Appearance"><p>Denim &amp; Espresso · Light</p></CollapsibleSection>
  </div>;
}
