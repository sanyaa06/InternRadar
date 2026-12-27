import { PanelDialog } from './PanelDialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark, ChartNoAxesColumn, Inbox, Radar as RadarIcon, Search, Trash2,
  Pencil, Plus, RefreshCw, CheckCircle2, AlertCircle,
} from 'lucide-react';
import type { Opportunity, OpportunityType } from '@/src/types/opportunity';
import { OPPORTUNITY_TYPES } from '@/src/types/opportunity';
import { deleteOpportunity, getOpportunities, reprocessStoredOpportunity, saveOpportunity, updateOpportunity } from '@/src/storage/opportunities';
import {
  createPickerActivationMessage,
  createPickerCancellationMessage,
  createSetPickerDebugMessage,
  isLinkedInTab,
  registerLinkedInSelectionListener,
  type ActiveLinkedInTab,
} from '@/src/utils/picker';
import { filterAndSortOpportunities } from '@/src/intelligence/search';
import { checkBackendHealth } from '@/src/intelligence/backendClient';
import { formatStipend, publicUrl, warningSeverity } from '@/src/intelligence/quality';
import { ApplicationEditor, Tracker, useApplications } from './Tracker';
import { Discover } from './Discover';
import type { ApplicationDraft } from '@/src/types/application';
import { GmailInbox } from './GmailInbox';
import { ComposeEmailButton, useComposer } from './OutreachComposer';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates, importLinkedInCompanies,
  type ImportedLinkedInCompany, type LinkedInCompanyCandidate } from '@/src/intelligence/linkedinSignals';

type TabName = 'Radar' | 'Saved' | 'Tracker' | 'Discover' | 'Inbox' | 'Insights';

type ConnectionState = 'checking' | 'connected' | 'disconnected' | 'not-linkedin';

interface PingResponse {
  ok: boolean;
  ready?: boolean;
}

interface SelectedDraft {
  text: string;
  authorName?: string;
  authorProfileUrl?: string;
  companyName?: string;
  originalUrl?: string;
  sourcePageUrl?: string;
  externalLinks?: string[];
  publishedAt?: string;
}

interface ExtractionResponse {
  ok: boolean;
  draft: SelectedDraft | null;
  reason?: string;
  reasonCode?: 'NO_SELECTION' | 'SELECTION_STALE' | 'UNSUPPORTED_DOM' | 'MISSING_PERMALINK' | 'EXTRACTION_FAILED' | 'READY';
}

const tabs: { name: TabName; icon: typeof RadarIcon }[] = [
  { name: 'Radar', icon: RadarIcon },
  { name: 'Saved', icon: Bookmark },
  { name: 'Tracker', icon: CheckCircle2 },
  { name: 'Discover', icon: Search },
  { name: 'Inbox', icon: Inbox },
  { name: 'Insights', icon: ChartNoAxesColumn },
];

const EMPTY_DRAFT = { text: '', authorName: '', companyName: '', originalUrl: '' };

export default function App() {
  const openComposer = useComposer();
  const [tab, setTab] = useState<TabName>('Radar');
  const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'All' | OpportunityType>('All');
  const [editing, setEditing] = useState<Opportunity | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('checking');
  const [selectedPreview, setSelectedPreview] = useState<SelectedDraft | null>(null);
  const [pickerActive, setPickerActive] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  const [automaticAI, setAutomaticAI] = useState(false);
  const [tracking, setTracking] = useState<Opportunity | null>(null);
  const [startupOutreach, setStartupOutreach] = useState<ApplicationDraft>();
  const [importedCompanies, setImportedCompanies] = useState<ImportedLinkedInCompany[]>([]);
  const [openCompanyId, setOpenCompanyId] = useState<string>();
  const applicationState = useApplications();
  const trackedCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of applicationState.records) {
      if (record.opportunityId) counts.set(record.opportunityId, (counts.get(record.opportunityId) ?? 0) + 1);
    }
    return counts;
  }, [applicationState.records]);
  const activeLinkedInTabId = useRef<number | null>(null);

  const [companyTypeFilter, setCompanyTypeFilter] = useState('All');
  const [domainFilter, setDomainFilter] = useState('All');
  const [workModeFilter, setWorkModeFilter] = useState('All');
  const [industryFilter, setIndustryFilter] = useState('All');
  const [confidenceFilter, setConfidenceFilter] = useState<'All' | 'high' | 'medium' | 'low'>('All');
  const [sort, setSort] = useState<'recent' | 'company' | 'deadline'>('recent');

  const [backendStatus, setBackendStatus] = useState<'checking' | 'connected' | 'offline'>('checking');

  const [saveAsOpportunity, setSaveAsOpportunity] = useState(true);
  const [saveAsStartupLead, setSaveAsStartupLead] = useState(false);
  const [saveAsCompanySignal, setSaveAsCompanySignal] = useState(false);
  const [selectedCompanyNames, setSelectedCompanyNames] = useState<string[]>([]);

  const [previewCandidates, setPreviewCandidates] = useState<LinkedInCompanyCandidate[]>([]);

  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      setOpportunities(await getOpportunities());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load saved opportunities.');
    } finally {
      setLoading(false);
    }
  };

  const pingLinkedInTab = async (tabId: number): Promise<boolean> => {
    try {
      const response = await browser.tabs.sendMessage(tabId, { type: 'PING_LINKEDIN_CONTENT' }) as PingResponse;
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  };

  const refreshSelectedPreview = async (tabId: number): Promise<void> => {
    try {
      const response = await browser.tabs.sendMessage(tabId, { type: 'GET_SELECTED_POST_PREVIEW' }) as ExtractionResponse;
      setSelectedPreview(response.draft);
      if (!response.ok) {
        setError(response.reason ?? 'The selected LinkedIn post could not be previewed.');
      } else {
        setError('');
        setStatus('Post selected.');
      }
    } catch {
      setSelectedPreview(null);
      setError('Could not refresh the selected LinkedIn post preview.');
    }
  };

  const refreshConnectionStatus = async (): Promise<void> => {
    setConnectionState('checking');
    try {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true }) as ActiveLinkedInTab[];
      if (!isLinkedInTab(activeTab)) {
        activeLinkedInTabId.current = null;
        setPickerActive(false);
        setSelectedPreview(null);
        setConnectionState('not-linkedin');
        return;
      }
      activeLinkedInTabId.current = activeTab.id;
      setConnectionState(await pingLinkedInTab(activeTab.id) ? 'connected' : 'disconnected');
    } catch {
      activeLinkedInTabId.current = null;
      setConnectionState('disconnected');
    }
  };

  const cancelPicker = async (notifyContent = true): Promise<void> => {
    const tabId = activeLinkedInTabId.current;
    if (notifyContent && tabId !== null) {
      try {
        await browser.tabs.sendMessage(tabId, createPickerCancellationMessage());
      } catch {
        // The tab may already be closed or navigated away.
      }
    }
    setPickerActive(false);
    setSelectedPreview(null);
  };

  const startPicker = async (): Promise<void> => {
    setStatus('');
    setError('');
    setConnectionState('checking');

    let activeTab: ActiveLinkedInTab | undefined;
    try {
      [activeTab] = await browser.tabs.query({ active: true, currentWindow: true }) as ActiveLinkedInTab[];
    } catch {
      setConnectionState('disconnected');
      setError('Could not access the active tab.');
      return;
    }

    if (!isLinkedInTab(activeTab)) {
      activeLinkedInTabId.current = null;
      setPickerActive(false);
      setConnectionState('not-linkedin');
      setError('Open a LinkedIn feed, post, search, or job page first.');
      return;
    }

    activeLinkedInTabId.current = activeTab.id;
    setSelectedPreview(null);

    let connected = await pingLinkedInTab(activeTab.id);
    if (!connected) {
      try {
        const reinjection = await browser.runtime.sendMessage({
          type: 'REINJECT_LINKEDIN_CONTENT',
          tabId: activeTab.id,
        }) as { ok?: boolean; reason?: string };
        if (!reinjection?.ok) {
          setConnectionState('disconnected');
          setError(reinjection?.reason
            ? `LinkedIn connection unavailable: ${reinjection.reason}. Refresh the LinkedIn page, then try again.`
            : 'LinkedIn connection unavailable. Refresh the LinkedIn page, then try again.');
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        connected = await pingLinkedInTab(activeTab.id);
      } catch {
        setConnectionState('disconnected');
        setError('LinkedIn connection unavailable. Refresh the LinkedIn page, then try again.');
        return;
      }
    }

    if (!connected) {
      setPickerActive(false);
      setConnectionState('disconnected');
      setError('LinkedIn is not ready yet. Reload the page and retry Pick a post.');
      return;
    }

    try {
      await browser.tabs.sendMessage(activeTab.id, createSetPickerDebugMessage(debugMode));
      const response = await browser.tabs.sendMessage(activeTab.id, createPickerActivationMessage()) as { ok?: boolean; ready?: boolean };
      if (!response?.ok || !response?.ready) {
        setPickerActive(false);
        setConnectionState('disconnected');
        setError('LinkedIn did not accept picker activation. Reload the page and try again.');
        return;
      }
      setConnectionState('connected');
      setPickerActive(true);
      setStatus('Selection mode active. Choose a LinkedIn post.');
    } catch {
      setPickerActive(false);
      setConnectionState('disconnected');
      setError('Could not activate the LinkedIn post picker. Reload the page and try again.');
    }
  };

  useEffect(() => {
    void refresh();
    void (async () => {
      try {
        const result = await browser.storage.local.get('internradar_auto_ai');
        setAutomaticAI(result.internradar_auto_ai === true);
      } catch {
        setAutomaticAI(false);
      }
    })();
    void (async () => {
      try {
        await checkBackendHealth();
        setBackendStatus('connected');
      } catch {
        setBackendStatus('offline');
      }
    })();

    const onStorageChanged = (changes: Record<string, { newValue?: unknown }>) => {
      if (changes.internradar_opportunities) void refresh();
      if (changes.internradar_auto_ai) setAutomaticAI(changes.internradar_auto_ai.newValue === true);
    };

    const onActivated = (activeInfo: { tabId: number }) => {
      const previousTabId = activeLinkedInTabId.current;
      if (previousTabId !== null && previousTabId !== activeInfo.tabId) {
        void cancelPicker(false);
        activeLinkedInTabId.current = null;
        setSelectedPreview(null);
      }
      void refreshConnectionStatus();
    };

    const onUpdated = (tabId: number) => {
      if (activeLinkedInTabId.current === tabId) void refreshConnectionStatus();
    };

    const onRemoved = (tabId: number) => {
      if (activeLinkedInTabId.current === tabId) {
        activeLinkedInTabId.current = null;
        setPickerActive(false);
        setSelectedPreview(null);
        setConnectionState('not-linkedin');
      }
    };

    browser.storage.onChanged.addListener(onStorageChanged);
    browser.tabs.onActivated.addListener(onActivated);
    browser.tabs.onUpdated.addListener(onUpdated);
    browser.tabs.onRemoved.addListener(onRemoved);

    const removeSelectionListener = registerLinkedInSelectionListener(
      browser.runtime.onMessage as unknown as Parameters<typeof registerLinkedInSelectionListener>[0],
      () => activeLinkedInTabId.current,
      {
        onSelected: () => {
          const tabId = activeLinkedInTabId.current;
          setPickerActive(false);
          if (tabId !== null) void refreshSelectedPreview(tabId);
        },
        onCancelled: () => {
          setPickerActive(false);
          setSelectedPreview(null);
          setStatus('Selection cancelled.');
        },
      },
    );

    return () => {
      browser.storage.onChanged.removeListener(onStorageChanged);
      browser.tabs.onActivated.removeListener(onActivated);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onRemoved.removeListener(onRemoved);
      removeSelectionListener();
    };
  }, [debugMode]);

  const filtered = useMemo(() => filterAndSortOpportunities(opportunities, {
    search,
    companyType: companyTypeFilter,
    category: filter,
    technicalDomain: domainFilter,
    workMode: workModeFilter,
    industry: industryFilter,
    confidence: confidenceFilter,
    sort,
  }), [opportunities, search, companyTypeFilter, filter, domainFilter, workModeFilter, industryFilter, confidenceFilter, sort]);

  const captureCurrentPost = async () => {
    setStatus('');
    setError('');
    setConnectionState('checking');

    let activeTab: { id?: number; url?: string } | undefined;
    try {
      [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
    } catch {
      setConnectionState('disconnected');
      setError('Could not access the active tab. Return to Chrome and try again.');
      return;
    }

    if (activeLinkedInTabId.current !== null && activeTab?.id !== activeLinkedInTabId.current) {
      setSelectedPreview(null);
      setPickerActive(false);
      setError('The active tab changed. Pick a LinkedIn post again.');
      return;
    }

    if (!activeTab?.id || !activeTab.url) {
      setConnectionState('not-linkedin');
      setError('Open a LinkedIn feed, post, search, or job page first.');
      return;
    }

    let isLinkedIn = false;
    try {
      const host = new URL(activeTab.url).hostname;
      isLinkedIn = host === 'linkedin.com' || host.endsWith('.linkedin.com');
    } catch {
      isLinkedIn = false;
    }
    if (!isLinkedIn) {
      setConnectionState('not-linkedin');
      setError('The active tab is not LinkedIn. Open a LinkedIn page, then try again.');
      return;
    }

    let connected = await pingLinkedInTab(activeTab.id);
    if (!connected) {
      try {
        const reinjection = await browser.runtime.sendMessage({
          type: 'REINJECT_LINKEDIN_CONTENT',
          tabId: activeTab.id,
        }) as { ok?: boolean; reason?: string };
        if (!reinjection?.ok) {
          setConnectionState('disconnected');
          setError(reinjection?.reason
            ? `LinkedIn connection unavailable: ${reinjection.reason}. Refresh the LinkedIn page, then try again.`
            : 'LinkedIn connection unavailable. Refresh the LinkedIn page, then try again.');
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        connected = await pingLinkedInTab(activeTab.id);
      } catch {
        setConnectionState('disconnected');
        setError('LinkedIn connection unavailable. Refresh the LinkedIn page, then try again.');
        return;
      }
    }

    if (!connected) {
      setConnectionState('disconnected');
      setError('LinkedIn is not ready yet. Reload the page and retry Capture, or use Manual capture.');
      return;
    }

    setConnectionState('connected');
    try {
      const response = await browser.tabs.sendMessage(activeTab.id, { type: 'EXTRACT_LINKEDIN_POST' }) as ExtractionResponse;
      if (!response.ok || !response.draft) {
        setSelectedPreview(response.draft);
        setError(response.reason ?? 'No LinkedIn post could be extracted from this page. Select an individual post and try again.');
        return;
      }
      setSelectedPreview(response.draft);
      const draftToSave = {
        ...response.draft,
        originalUrl: selectedPreview?.originalUrl?.trim() || response.draft.originalUrl,
      };
      setSelectedPreview(draftToSave);
      const category = classifyLinkedInSignal(draftToSave.text);
      let result: Awaited<ReturnType<typeof saveOpportunity>> | undefined;
      if (saveAsOpportunity) {
        result = await saveOpportunity(draftToSave);
        if (automaticAI && result.saved && result.opportunity) {
          void browser.runtime.sendMessage({ type: 'AI_ANALYZE_OPPORTUNITY', opportunityId: result.opportunity.id, force: false });
        }
      }
      const candidates = extractLinkedInCompanyCandidates(draftToSave);
      const selected = candidates.filter(candidate => selectedCompanyNames.length === 0
        ? candidate === candidates[0]
        : selectedCompanyNames.includes(candidate.name));
      let imported: ImportedLinkedInCompany[] = [];
      if ((saveAsStartupLead || saveAsCompanySignal) && selected.length) {
        imported = await importLinkedInCompanies(draftToSave, selected, category);
        setImportedCompanies(imported);
      }
      const routes = [result?.saved ? 'Saved opportunity' : saveAsOpportunity && result?.duplicate ? 'already saved' : undefined,
        imported.length ? `${imported.length} company${imported.length === 1 ? '' : 's'} resolved in the library` : undefined].filter(Boolean);
      setStatus(routes.length ? routes.join(' · ') : 'Choose at least one capture route.');
    } catch {
      setConnectionState('disconnected');
      setError('LinkedIn was connected, but extraction could not finish. Reload the LinkedIn page and try again.');
    }
  };

  const saveManual = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft.text.trim()) {
      setError('Post text is required.');
      return;
    }
    const manualDraft = {
      text: draft.text.trim(),
      authorName: draft.authorName?.trim() || undefined,
      companyName: draft.companyName?.trim() || undefined,
      originalUrl: draft.originalUrl.trim() || undefined,
    };
    const category = classifyLinkedInSignal(manualDraft.text);
    const candidates = extractLinkedInCompanyCandidates(manualDraft);
    const result = saveAsOpportunity ? await saveOpportunity(manualDraft) : undefined;
    const imported = (saveAsStartupLead || saveAsCompanySignal) && candidates.length
      ? await importLinkedInCompanies(manualDraft, candidates, category) : [];
    if (imported.length) setImportedCompanies(imported);
    const routes = [result?.saved ? 'Manual capture saved' : result?.duplicate ? 'This post is already saved' : undefined,
      imported.length ? `${imported.length} company${imported.length === 1 ? '' : 's'} resolved in the library` : undefined].filter(Boolean);
    setStatus(routes.length ? routes.join(' · ') : 'Choose at least one capture route.');
    setManualOpen(false);
    setDraft(EMPTY_DRAFT);
    await refresh();
  };

  useEffect(() => {
    if (!selectedPreview) {
      setPreviewCandidates([]); setSelectedCompanyNames([]); return;
    }
    const draft = {
      text: selectedPreview.text,
      authorName: selectedPreview.authorName,
      authorProfileUrl: undefined,
      companyName: selectedPreview.companyName,
      originalUrl: selectedPreview.originalUrl,
    };
    const category = classifyLinkedInSignal(draft.text);
    const candidates = extractLinkedInCompanyCandidates(draft);
    setPreviewCandidates(candidates);
    setSelectedCompanyNames(candidates.slice(0, 1).map(candidate => candidate.name));
    setSaveAsOpportunity(category === 'Internship announcement' || category === 'Full-time hiring announcement');
    setSaveAsStartupLead(category !== 'Unrelated post' && Boolean(candidates.length));
    setSaveAsCompanySignal(['Funding announcement', 'Product launch', 'Expansion announcement', 'Founder announcement', 'Engineering or technical discussion', 'Technical experience', 'Historical internship experience', 'Internship retrospective', 'General company mention', 'Accelerator participation', 'Company announcement'].includes(category));
  }, [selectedPreview]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <div className="wordmark">internradar</div>
          <h1>{tab}</h1>
        </div>
        <button className="icon-button" onClick={() => void refresh()} title="Refresh" aria-label="Refresh"><RefreshCw size={16} /></button>
      </header>

      <main className="content">
        {status && <div className="notice success" role="status"><CheckCircle2 size={16} />{status}</div>}
        {!!importedCompanies.length && tab === 'Radar' && <section className="selected-preview">
          <strong>Captured startup company{importedCompanies.length === 1 ? '' : 's'}</strong>
          {importedCompanies.map(company => <article className="capture-company-result" key={company.companyId}>
            <p>{company.name} · {company.created ? 'Added to company library' : 'Matched existing company'} · {company.category}</p>
            <p>{company.evidence}</p>
            <div className="tracker-actions">
              <button className="primary-button" onClick={() => { setOpenCompanyId(company.companyId); setTab('Discover'); }}>Open company</button>
              <button className="secondary-button" onClick={() => openComposer({
                company: company.name, companyId: company.companyId, startupId: company.companyId,
                advertised: company.category === 'Internship announcement',
                purpose: company.category === 'Internship announcement' ? 'Advertised internship' : 'Speculative outreach',
                linkedinPostText: selectedPreview?.text,
                linkedinPostUrl: selectedPreview?.originalUrl,
                linkedinAuthor: selectedPreview?.authorName,
                linkedinPublishedAt: selectedPreview?.publishedAt,
                linkedinSignalCategory: company.category,
                linkedinEvidence: [company.evidence],
              })}>Compose email</button>
            </div>
          </article>)}
        </section>}
        {error && <div className="notice error" role="alert"><AlertCircle size={16} />{error}</div>}

        {tab === 'Radar' && (
          <section className="radar">
            <div className="capture-card">
              <div className="capture-icon"><RadarIcon size={22} /></div>
              <div>
                <h2>Capture this post</h2>
                <p>Select an individual LinkedIn post, then capture it.</p>
                <div className={`connection-status ${connectionState}`}>
                  <span />
                  {connectionState === 'connected' && 'LinkedIn connected'}
                  {connectionState === 'disconnected' && 'LinkedIn unavailable'}
                  {connectionState === 'checking' && 'Checking LinkedIn'}
                  {connectionState === 'not-linkedin' && 'Open a LinkedIn page'}
                </div>
              </div>
            </div>
            {selectedPreview ? (
              <div className="selected-preview">
                <div className="selected-preview-meta">
                  <strong>{selectedPreview.authorName ?? 'Author unavailable'}</strong>
                  {selectedPreview.companyName && <span>{selectedPreview.companyName}</span>}
                </div>
                <p>{selectedPreview.text}</p>
                <p><strong>Signal:</strong> {classifyLinkedInSignal(selectedPreview.text)}</p>
                {previewCandidates.length > 0 && <div className="startup-candidate-list">
                  <strong>Company candidates</strong>
                  {previewCandidates.map(candidate => <label key={candidate.name}>
                    <input type="checkbox" checked={selectedCompanyNames.includes(candidate.name)} onChange={event => setSelectedCompanyNames(previous =>
                      event.target.checked ? [...previous, candidate.name] : previous.filter(name => name !== candidate.name))} />
                    {candidate.name} · {candidate.role}
                  </label>)}
                </div>}
                <div className="capture-routing">
                  <label><input type="checkbox" checked={saveAsOpportunity} onChange={event => setSaveAsOpportunity(event.target.checked)} /> Save as opportunity</label>
                  <label><input type="checkbox" checked={saveAsStartupLead} onChange={event => setSaveAsStartupLead(event.target.checked)} /> Save as startup lead</label>
                  <label><input type="checkbox" checked={saveAsCompanySignal} onChange={event => setSaveAsCompanySignal(event.target.checked)} /> Save as company signal</label>
                </div>
                {!selectedPreview.originalUrl && (
                  <label className="missing-permalink-input">Post permalink (optional)
                    <input
                      type="url"
                      placeholder="https://www.linkedin.com/feed/update/urn:li:activity:..."
                      value={selectedPreview.originalUrl ?? ''}
                      onChange={(event) => setSelectedPreview({
                        ...selectedPreview,
                        originalUrl: event.target.value.trim() || undefined,
                      })}
                    />
                  </label>
                )}
              </div>
            ) : (
              <div className="selection-instruction">Click a LinkedIn post to select it, or use the post's "Save to InternRadar" button.</div>
            )}
            <button className="primary-button" onClick={() => void captureCurrentPost()} disabled={!selectedPreview || (!saveAsOpportunity && !saveAsStartupLead && !saveAsCompanySignal)}><Plus size={17} />Save selected routes</button>
            <button className="secondary-button" onClick={() => { setDraft(EMPTY_DRAFT); setManualOpen(true); }}>Manual capture</button>
            <button className="primary-button" onClick={() => void startPicker()}><RadarIcon size={17} />Pick a post</button>
            {pickerActive && (
              <div className="selection-instruction">
                <strong>Selection mode active</strong>
                <p>Hover and click one LinkedIn post. Press Escape or cancel below.</p>
                <button className="secondary-button" onClick={() => void cancelPicker()}>Cancel selection</button>
              </div>
            )}
            <details className="diagnostics">
              <summary>Diagnostics</summary>
              <label className="debug-toggle"><input type="checkbox" checked={debugMode} onChange={(event) => {
                const enabled = event.target.checked;
                setDebugMode(enabled);
                const tabId = activeLinkedInTabId.current;
                if (tabId !== null) void browser.tabs.sendMessage(tabId, createSetPickerDebugMessage(enabled));
              }} />Debug diagnostics</label>
              <div className="backend-status">AI backend: {backendStatus === 'connected' ? 'connected' : backendStatus === 'checking' ? 'checking' : 'offline'}</div>
            </details>
            <label className="ai-toggle"><input type="checkbox" checked={automaticAI} onChange={async (event) => {
              const enabled = event.target.checked;
              setAutomaticAI(enabled);
              await browser.storage.local.set({ internradar_auto_ai: enabled });
            }} />Automatic AI enrichment (sends captured text externally)</label>

            <div className="section-heading"><h3>Recently captured</h3><span>{opportunities.length}</span></div>
            {loading ? <div className="loading">Loading opportunities…</div> : opportunities.length === 0 ? (
              <div className="empty-state"><RadarIcon size={26} /><h3>No captures yet</h3><p>Use the capture action on a LinkedIn post or manual capture.</p></div>
            ) : <OpportunityList items={opportunities.slice(0, 5)} compact />}
          </section>
        )}

        {tab === 'Saved' && (
          <section>
            <div className="structured-controls">
              <label className="search-box"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search company, role, skills..." /></label>
              <div className="filter-grid">
                <select value={filter} onChange={(event) => setFilter(event.target.value as 'All' | OpportunityType)}>
                  <option value="All">All categories</option>
                  {OPPORTUNITY_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
                </select>
                <select value={companyTypeFilter} onChange={(event) => setCompanyTypeFilter(event.target.value)}>
                  <option value="All">All company types</option>
                  {['Startup','Big Tech','MNC','SME','Government or public sector','Other','Unknown'].map((value) => <option key={value}>{value}</option>)}
                </select>
                <select value={domainFilter} onChange={(event) => setDomainFilter(event.target.value)}>
                  <option value="All">All domains</option>
                  {['Software engineering','Backend','Frontend','Full stack','AI/ML','Data science','DevOps','Cloud','Cybersecurity','Product management','Business analytics','Other'].map((value) => <option key={value}>{value}</option>)}
                </select>
                <select value={workModeFilter} onChange={(event) => setWorkModeFilter(event.target.value)}>
                  <option value="All">All work modes</option>
                  {['Remote','Hybrid','On-site','Unknown'].map((value) => <option key={value}>{value}</option>)}
                </select>
                <select value={industryFilter} onChange={(event) => setIndustryFilter(event.target.value)}>
                  <option value="All">All industries</option>
                  {['AI','Fintech','Healthtech','Edtech','SaaS','E-commerce','Cybersecurity','Developer tools','Enterprise technology','Other','Unknown'].map((value) => <option key={value}>{value}</option>)}
                </select>
                <select value={confidenceFilter} onChange={(event) => setConfidenceFilter(event.target.value as 'All' | 'high' | 'medium' | 'low')}>
                  <option value="All">All confidence</option>
                  <option value="high">High confidence</option>
                  <option value="medium">Medium confidence</option>
                  <option value="low">Low confidence</option>
                </select>
                <select value={sort} onChange={(event) => setSort(event.target.value as 'recent' | 'company' | 'deadline')}>
                  <option value="recent">Recently captured</option>
                  <option value="company">Company name</option>
                  <option value="deadline">Application deadline</option>
                </select>
              </div>
              <div className="section-heading"><h3>Results</h3><span>{filtered.length}</span></div>
            </div>
            {loading ? <div className="loading">Loading opportunities…</div> : filtered.length === 0 ? (
              <div className="empty-state"><Bookmark size={26} /><h3>No saved opportunities</h3><p>{search || filter !== 'All' ? 'Try clearing the search or filter.' : 'Captured opportunities will appear here.'}</p></div>
            ) : (
              <OpportunityList
                items={filtered}
                onTrack={setTracking}
                trackedCounts={trackedCounts}
                onEdit={setEditing}
                onRecapture={async (id) => {
                  try {
                    const [active] = await browser.tabs.query({ active: true, currentWindow: true });
                    const ok = isLinkedInTab(active) && await browser.runtime.sendMessage({ type: 'RECAPTURE_OPPORTUNITY', id, tabId: active.id });
                    if (!ok) throw new Error();
                    await refresh();
                    setStatus('Post recaptured. You can run AI analysis on the updated text.');
                  } catch { setError('Open the original LinkedIn post, expand its text, then try Recapture again.'); }
                }}
                onDelete={async (id) => { await deleteOpportunity(id); await refresh(); setStatus('Opportunity deleted.'); }}
                onReprocess={async (id) => { await reprocessStoredOpportunity(id); await refresh(); setStatus('Opportunity reprocessed.'); }}
                onAIAnalyze={async (id, force) => {
                  setStatus(force ? 'Forced AI reanalysis queued.' : 'AI analysis queued.');
                  const result = await browser.runtime.sendMessage({ type: 'AI_ANALYZE_OPPORTUNITY', opportunityId: id, force }) as { ok?: boolean; reason?: string };
                  if (!result?.ok) setError(result?.reason ?? 'AI analysis failed.');
                  await refresh();
                }}
              />
            )}
          </section>
        )}

        {tab === 'Tracker' && <Tracker records={applicationState.records} opportunities={opportunities}
          loading={applicationState.loading} storageError={applicationState.error} />}
        {tab === 'Discover' && <Discover records={applicationState.records} onTrack={setStartupOutreach} openCompanyId={openCompanyId}
          linkedinContext={(() => {
            const imported = importedCompanies.find(company => company.companyId === openCompanyId);
            return imported ? {
              postText: selectedPreview?.text,
              postUrl: selectedPreview?.originalUrl,
              author: selectedPreview?.authorName,
              publishedAt: selectedPreview?.publishedAt,
              signalCategory: imported.category,
              evidence: [imported.evidence],
            } : undefined;
          })()} />}
        {(tab === 'Inbox') && <GmailInbox records={applicationState.records} />}
        {(tab === 'Insights') && (
          <div className="empty-state">
            <p>No insights available yet.</p>
          </div>
        )}
      </main>

      <nav className="nav-tabs" aria-label="Main navigation">
        {tabs.map(({ name, icon: Icon }) => (
          <button key={name} className={tab === name ? 'active' : ''} aria-current={tab === name ? 'page' : undefined} onClick={() => { setTab(name); setStatus(''); setError(''); }}>
            <Icon size={16} aria-hidden="true" /><span>{name}</span>
          </button>
        ))}
      </nav>

      {tracking && <ApplicationEditor records={applicationState.records} opportunity={tracking}
        onClose={() => setTracking(null)} onCreated={() => { setTab('Tracker'); setError(''); setStatus('Application tracking started.'); }} />}
      {startupOutreach && <ApplicationEditor records={applicationState.records} initialDraft={startupOutreach}
        onClose={() => setStartupOutreach(undefined)} onCreated={() => { setTab('Tracker'); setError(''); setStatus('Startup outreach shortlisted.'); }} />}

      {manualOpen && (
        <PanelDialog titleId="manual-capture-title" onDismiss={() => setManualOpen(false)}>
          <form className="modal" onSubmit={saveManual}>
            <h2 id="manual-capture-title">Manual capture</h2>
            <label>Post text<textarea required rows={5} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} /></label>
            <label>Author name (optional)<input value={draft.authorName ?? ''} onChange={(event) => setDraft({ ...draft, authorName: event.target.value })} /></label>
            <label>Company name (optional)<input value={draft.companyName ?? ''} onChange={(event) => setDraft({ ...draft, companyName: event.target.value })} /></label>
            <label>Post permalink (optional)<input type="url" value={draft.originalUrl} onChange={(event) => setDraft({ ...draft, originalUrl: event.target.value })} /></label>
            <div className="capture-routing">
              <label><input type="checkbox" checked={saveAsOpportunity} onChange={event => setSaveAsOpportunity(event.target.checked)} /> Save as opportunity</label>
              <label><input type="checkbox" checked={saveAsStartupLead} onChange={event => setSaveAsStartupLead(event.target.checked)} /> Save as startup lead</label>
              <label><input type="checkbox" checked={saveAsCompanySignal} onChange={event => setSaveAsCompanySignal(event.target.checked)} /> Save as company signal</label>
            </div>
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={() => setManualOpen(false)}>Cancel</button><button className="primary-button" type="submit">Save capture</button></div>
          </form>
        </PanelDialog>
      )}

      {editing && (
        <PanelDialog titleId="edit-opportunity-title" onDismiss={() => setEditing(null)}>
          <form className="modal" onSubmit={async (event) => {
            event.preventDefault();
            const structured = editing.structured;
            const corrections = { ...editing.userCorrections };
            if (editing.companyName?.trim()) corrections.hiringCompanyName = {
              value: editing.companyName.trim(), confidence: 'high', evidence: ['User corrected'], method: 'manual-correction',
            }; else delete corrections.hiringCompanyName;
            if (editing.companyName?.trim()) {
              structured.hiringCompanyName = corrections.hiringCompanyName as typeof structured.hiringCompanyName;
            }
            await updateOpportunity({
              ...editing,
              rawText: editing.rawText ?? editing.text,
              structured,
              userCorrections: corrections,
              verificationStatus: 'verified',
            });
            setEditing(null);
            await refresh();
            setStatus('Opportunity updated.');
          }}>
            <h2 id="edit-opportunity-title">Edit capture</h2>
            <label>Post text<textarea required rows={5} value={editing.text} onChange={(event) => setEditing({ ...editing, text: event.target.value })} /></label>
            <label>Author name<input value={editing.authorName ?? ''} onChange={(event) => setEditing({ ...editing, authorName: event.target.value || undefined })} /></label>
            <label>Company name<input value={editing.companyName ?? ''} onChange={(event) => setEditing({ ...editing, companyName: event.target.value || undefined })} /></label>
            <label>Post permalink (optional)<input type="url" value={editing.originalUrl ?? ''} onChange={(event) => setEditing({ ...editing, originalUrl: event.target.value.trim() || undefined })} /></label>
            <label>Classification<select value={editing.category} onChange={(event) => setEditing({ ...editing, category: event.target.value as OpportunityType })}><option value={editing.category}>{editing.category}</option></select></label>
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={() => setEditing(null)}>Cancel</button><button className="primary-button" type="submit">Save changes</button></div>
          </form>
        </PanelDialog>
      )}
    </div>
  );
}

function OpportunityList({ items, compact = false, onEdit, onDelete, onReprocess, onAIAnalyze, onRecapture, onTrack, trackedCounts }: {
  items: Opportunity[];
  compact?: boolean;
  onEdit?: (item: Opportunity) => void;
  onDelete?: (id: string) => void;
  onReprocess?: (id: string) => void;
  onAIAnalyze?: (id: string, force?: boolean) => void;
  onRecapture?: (id: string) => void;
  onTrack?: (item: Opportunity) => void;
  trackedCounts?: ReadonlyMap<string, number>;
}) {
  return <div className="opportunity-list">{items.map((item) => {
    const structure = item.structured;
    const company = typeof structure?.hiringCompanyName?.value === 'string' && !/^unknown$/i.test(structure.hiringCompanyName.value)
      ? structure.hiringCompanyName.value
      : undefined;
    const roles = structure?.roleTitles?.map((role) => role.title).filter(Boolean) ?? [];
    const location = typeof structure?.location?.value === 'string' ? structure.location.value : undefined;
    const workMode = typeof structure?.workMode?.value === 'string' ? structure.workMode.value : undefined;
    const duration = typeof structure?.duration?.value === 'string' ? structure.duration.value : undefined;
    const deadline = typeof structure?.applicationDeadline?.value === 'string' ? structure.applicationDeadline.value : undefined;
    const stipendText = formatStipend(structure.stipend);
    const values = (fields: typeof structure.requiredSkills) => [...new Set(fields.map(field => String(field.value)).filter(value => value && value !== 'Unknown'))];
    const emails = values(structure.applicationEmails).filter(email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && (item.rawText ?? item.text).includes(email));
    const urls = values(structure.applicationUrls).flatMap(url => publicUrl(url) ?? []);
    const methods = values(structure.applicationMethods);
    const instructions = [...new Set(structure.applicationMethods.flatMap(method => method.evidence)
      .filter(quote => (item.rawText ?? item.text).toLowerCase().includes(quote.toLowerCase()) && !urls.includes(quote) && !emails.includes(quote)))];
    const profile = item.authorProfileUrl && publicUrl(item.authorProfileUrl);

    return <article className="opportunity-card structured-card" key={item.id}>
      <div className="card-meta"><span className="category">{item.category}</span><span>{new Date(item.capturedAt).toLocaleDateString()}</span></div>
      <h3 className="company-title">{company ?? roles[0] ?? item.category}</h3>
      {onTrack && <div className="tracker-actions"><button className="primary-button" onClick={() => onTrack(item)}>Track application</button>
        <ComposeEmailButton context={{ company, role: roles[0], recipients: emails, opportunityId: item.id, advertised: false }} />
        {!!trackedCounts?.get(item.id) && <span>{trackedCounts.get(item.id)} tracked</span>}</div>}
      {!company && <p>Company not identified</p>}
      <div className="tag-row">
        {typeof structure?.companyType?.value === 'string' && structure.companyType.value !== 'Unknown' && <span className="tag">{structure.companyType.value}</span>}
        {structure?.industry?.map((industry) => <span className="tag" key={String(industry.value)}>{String(industry.value)}</span>)}
      </div>
      {roles.length > (company ? 0 : 1) && <p className="role-summary"><strong>{roles.slice(company ? 0 : 1, 3).join(' · ')}</strong></p>}
      {roles.length > 3 && <details><summary>+{roles.length - 3} more roles</summary><ul>{roles.slice(3).map(role => <li key={role}>{role}</li>)}</ul></details>}
      <div className="structured-summary">
        {location && location.toLowerCase() !== workMode?.toLowerCase() && <span>{location}</span>}{workMode && workMode !== 'Unknown' && <span>{workMode}</span>}
        {duration && <span>{duration.replace(/\b(Months?|Weeks?|Days?)\b/g, word => word.toLowerCase())}</span>}{stipendText && <span>{stipendText}</span>}{deadline && <span>Deadline: {deadline}</span>}
        {typeof structure.startDate?.value === 'string' && <span>Starts: {structure.startDate.value}</span>}
      </div>
      {([['Required', structure.requiredSkills], ['Preferred', structure.preferredSkills], ['Eligibility', structure.eligibilityRequirements]] as const)
        .map(([label, fields]) => values(fields).length > 0 && <p key={label}><strong>{label}</strong> {values(fields).join(' · ')}</p>)}
      {structure.skillGroups?.map(group => <p key={group.evidence}><strong>{group.preferred ? 'Preferred · ' : ''}{group.type === 'any_of' ? `Any ${group.minimumRequired}` : 'All of'}</strong> {group.skills.join(' / ')}</p>)}
      {(emails.length > 0 || urls.length > 0 || methods.length > 0 || profile) && <section className="apply-section">
        <h4>How to apply</h4>
        {emails.map(email => <div key={email}>{email} <button type="button" onClick={event => {
          const button = event.currentTarget;
          void navigator.clipboard.writeText(email).then(() => { button.textContent = 'Copied'; }, () => { button.textContent = 'Copy failed'; });
        }}>Copy</button></div>)}
        {urls.map(url => <div key={url}><a href={url} target="_blank" rel="noreferrer">Open application · {new URL(url).hostname}</a></div>)}
        {methods.length > 0 && <p>{methods.join(' · ')}</p>}
        {instructions.map(instruction => <p key={instruction}>{instruction}</p>)}
        {profile && <a href={profile} target="_blank" rel="noreferrer">Open author profile</a>}
      </section>}
      <span className="ai-status">AI: {(item.aiEnrichmentStatus ?? 'not-analyzed').replaceAll('-', ' ')}{item.aiEnrichmentStatus === 'ai-enriched' && item.aiWarnings?.length ? ' · notes available' : ''}</span>
      {item.capture?.completeness === 'possibly-truncated' && <p>Post may be incomplete. Expand it on LinkedIn and recapture.</p>}
      {(item.aiWarnings?.length || item.aiProvider) ? <details className="ai-evidence">
        <summary>Analysis diagnostics</summary>
        {item.aiProvider && <p>{item.aiProvider}{item.aiModel ? ` · ${item.aiModel}` : ''}{item.aiAnalyzedAt ? ` · ${new Date(item.aiAnalyzedAt).toLocaleString()}` : ''}</p>}
        {(item.aiWarningDetails ?? item.aiWarnings?.map(message => ({ severity: warningSeverity(message), message })))
          ?.map(({ severity, message }, index) => <p className="ai-warning" key={`${index}-${message}`}>{severity} · {message}</p>)}
      </details> : null}
      <OpportunityEvidence item={item} />
      <div className="card-footer"><span>{item.authorName ? `By ${item.authorName}` : 'Author unavailable'}</span>{!compact && <div className="card-actions">
        {onRecapture && item.originalUrl && <button onClick={() => onRecapture(item.id)}>Recapture</button>}
        {item.originalUrl && <button onClick={() => window.open(item.originalUrl, '_blank', 'noopener,noreferrer')} title="Open LinkedIn post">in</button>}
        {onReprocess && <button onClick={() => onReprocess(item.id)} title="Reprocess opportunity">↻</button>}
        {onAIAnalyze && <button onClick={() => onAIAnalyze(item.id, item.aiEnrichmentStatus === 'ai-enriched' || item.aiEnrichmentStatus === 'needs-review')} title="AI analyze or reanalyze opportunity">AI</button>}
        {onEdit && <button onClick={() => onEdit(item)} title="Edit"><Pencil size={15} /></button>}
        {onDelete && <button onClick={() => onDelete(item.id)} title="Delete"><Trash2 size={15} /></button>}
      </div>}</div>
      <details className="raw-post"><summary>View full opportunity</summary><p>{item.rawText ?? item.text}</p></details>
    </article>;
  })}</div>;
}

function OpportunityEvidence({ item }: { item: Opportunity }) {
  const groups = new Map<string, ReturnType<typeof getOpportunityEvidence>>();
  for (const row of getOpportunityEvidence(item)) {
    const [group, ...label] = row.label.split(' · ');
    if (!group) continue;
    const rows = groups.get(group) ?? [];
    rows.push({ ...row, label: label.join(' · ') });
    groups.set(group, rows);
  }
  return groups.size > 0 && <details className="ai-evidence"><summary>Source evidence</summary>
    {[...groups].map(([group, rows]) => <section key={group}>
      <h4>{group}</h4>
      {rows.map(({ label, value, evidence }) => <div className="evidence-item" key={`${label}-${value}`}>
        <strong>{label}: {value}</strong>
        {evidence.map(quote => <blockquote key={quote}>{quote}</blockquote>)}
      </div>)}
    </section>)}
  </details>;
}

function getOpportunityEvidence(item: Opportunity): Array<{ label: string; value: string; evidence: string[] }> {
  const rows: Array<{ label: string; value: string; evidence: string[] }> = [];
  const structured = item.structured as unknown as Record<string, unknown>;
  const labels: Record<string, string> = {
    hiringCompanyName: 'Company · Hiring organization', authorEmployer: 'Company · Author employer',
    companyType: 'Company · Type', industry: 'Company · Industry', roleTitles: 'Roles · Advertised role',
    requiredSkills: 'Skills · Required', preferredSkills: 'Skills · Preferred', mentionedSkills: 'Skills · Mentioned',
    technicalDomains: 'Skills · Technical domain', eligibilityRequirements: 'Internship details · Eligibility',
    location: 'Internship details · Location', workMode: 'Internship details · Work arrangement',
    duration: 'Internship details · Duration', startDate: 'Internship details · Start date', applicationDeadline: 'Internship details · Deadline',
    applicationMethods: 'Application information · Method', applicationEmails: 'Application information · Email', applicationUrls: 'Application information · Link',
  };
  for (const [key, label] of Object.entries(labels)) {
    const raw = structured[key];
    const values = Array.isArray(raw) ? raw : [raw];
    for (const entry of values) {
      if (!entry || typeof entry !== 'object') continue;
      const field = entry as { value?: unknown; title?: unknown; evidence?: unknown; method?: string };
      const value = typeof field.value === 'string' || typeof field.value === 'number'
        ? String(field.value)
        : typeof field.title === 'string' ? field.title : '';
      if (!value || value === 'Unknown') continue;
      const evidence = Array.isArray(field.evidence)
        ? field.evidence.filter((quote): quote is string => typeof quote === 'string')
        : [];
      const method = field.method ?? '';
      const source = key in item.userCorrections ? 'User correction' : /domain-keyword|industry-keyword|derived/.test(method)
        ? 'Derived' : /ai/.test(method) ? 'AI' : 'Rules';
      const quotes = [...new Set(evidence)];
      if (!rows.some(row => row.label === `${label} · ${source}` && row.value === value)) rows.push({ label: `${label} · ${source}`, value, evidence: quotes });
    }
  }
  return rows;
}
