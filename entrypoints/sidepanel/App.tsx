import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark, Inbox, Radar as RadarIcon, Search, Sparkles, Trash2,
  Pencil, Plus, RefreshCw, CheckCircle2, AlertCircle,
} from 'lucide-react';
import type { Opportunity, OpportunityType } from '@/src/types/opportunity';
import { OPPORTUNITY_TYPES } from '@/src/types/opportunity';
import { deleteOpportunity, getOpportunities, saveOpportunity, updateOpportunity } from '@/src/storage/opportunities';
import {
  createPickerActivationMessage,
  createPickerCancellationMessage,
  createSetPickerDebugMessage,
  isLinkedInTab,
  registerLinkedInSelectionListener,
  type ActiveLinkedInTab,
} from '@/src/utils/picker';

type TabName = 'Radar' | 'Saved' | 'Tracker' | 'Inbox' | 'Insights';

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
  { name: 'Inbox', icon: Inbox },
  { name: 'Insights', icon: Sparkles },
];

const EMPTY_DRAFT = { text: '', authorName: '', companyName: '', originalUrl: '' };

export default function App() {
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
  const activeLinkedInTabId = useRef<number | null>(null);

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
            ? `LinkedIn connection unavailable: ${reinjection.reason}`
            : 'LinkedIn connection unavailable. Reload the LinkedIn page, then try again.');
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        connected = await pingLinkedInTab(activeTab.id);
      } catch {
        setConnectionState('disconnected');
        setError('LinkedIn connection unavailable. Reload the LinkedIn page, then try again.');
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
    void refreshConnectionStatus();

    const onStorageChanged = (changes: Record<string, { newValue?: unknown }>) => {
      if (changes.internradar_opportunities) void refresh();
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

  const filtered = useMemo(() => opportunities.filter((item) => {
    const matchesType = filter === 'All' || item.category === filter;
    const haystack = `${item.text} ${item.authorName ?? ''} ${item.companyName ?? ''}`.toLowerCase();
    return matchesType && haystack.includes(search.toLowerCase());
  }), [opportunities, search, filter]);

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
            ? `LinkedIn connection unavailable: ${reinjection.reason}`
            : 'LinkedIn connection unavailable. Reload the LinkedIn page, then try again.');
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        connected = await pingLinkedInTab(activeTab.id);
      } catch {
        setConnectionState('disconnected');
        setError('LinkedIn connection unavailable. Reload the LinkedIn page, then try again.');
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
      const result = await saveOpportunity(draftToSave);
      setStatus(result.duplicate ? 'This post is already saved.' : 'Post saved to Saved.');
      await refresh();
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
    const result = await saveOpportunity({
      text: draft.text.trim(),
      authorName: draft.authorName?.trim() || undefined,
      companyName: draft.companyName?.trim() || undefined,
      originalUrl: draft.originalUrl.trim() || undefined,
    });
    setStatus(result.duplicate ? 'This post is already saved.' : 'Manual capture saved.');
    setManualOpen(false);
    setDraft(EMPTY_DRAFT);
    await refresh();
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">INTERNRADAR</p>
          <h1>{tab}</h1>
        </div>
        <button className="icon-button" onClick={() => void refresh()} title="Refresh"><RefreshCw size={16} /></button>
      </header>

      <main className="content">
        {status && <div className="notice success"><CheckCircle2 size={16} />{status}</div>}
        {error && <div className="notice error"><AlertCircle size={16} />{error}</div>}

        {tab === 'Radar' && (
          <section>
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
            <button className="primary-button" onClick={() => void captureCurrentPost()} disabled={!selectedPreview}><Plus size={17} />Save opportunity</button>
            <button className="secondary-button" onClick={() => { setDraft(EMPTY_DRAFT); setManualOpen(true); }}>Manual capture</button>
            <button className="primary-button" onClick={() => void startPicker()}><RadarIcon size={17} />Pick a post</button>
            {pickerActive && (
              <div className="selection-instruction">
                <strong>Selection mode active</strong>
                <p>Hover and click one LinkedIn post. Press Escape or cancel below.</p>
                <button className="secondary-button" onClick={() => void cancelPicker()}>Cancel selection</button>
              </div>
            )}
            <label className="debug-toggle"><input type="checkbox" checked={debugMode} onChange={(event) => {
              const enabled = event.target.checked;
              setDebugMode(enabled);
              const tabId = activeLinkedInTabId.current;
              if (tabId !== null) void browser.tabs.sendMessage(tabId, createSetPickerDebugMessage(enabled));
            }} />Debug diagnostics</label>

            <div className="section-heading"><h3>Recently captured</h3><span>{opportunities.length}</span></div>
            {loading ? <div className="loading">Loading opportunities…</div> : opportunities.length === 0 ? (
              <div className="empty-state"><RadarIcon size={26} /><h3>No captures yet</h3><p>Use the capture action on a LinkedIn post or manual capture.</p></div>
            ) : <OpportunityList items={opportunities.slice(0, 5)} compact />}
          </section>
        )}

        {tab === 'Saved' && (
          <section>
            <div className="controls">
              <label className="search-box"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search captures" /></label>
              <select value={filter} onChange={(event) => setFilter(event.target.value as 'All' | OpportunityType)}>
                <option value="All">All types</option>
                {OPPORTUNITY_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
              </select>
            </div>
            {loading ? <div className="loading">Loading opportunities…</div> : filtered.length === 0 ? (
              <div className="empty-state"><Bookmark size={26} /><h3>No saved opportunities</h3><p>{search || filter !== 'All' ? 'Try clearing the search or filter.' : 'Captured opportunities will appear here.'}</p></div>
            ) : (
              <OpportunityList
                items={filtered}
                onEdit={setEditing}
                onDelete={async (id) => { await deleteOpportunity(id); await refresh(); setStatus('Opportunity deleted.'); }}
              />
            )}
          </section>
        )}

        {tab !== 'Radar' && tab !== 'Saved' && (
          <div className="empty-state placeholder">
            {tab === 'Tracker' && <CheckCircle2 size={28} />}
            {tab === 'Inbox' && <Inbox size={28} />}
            {tab === 'Insights' && <Sparkles size={28} />}
            <h3>{tab}</h3><p>This tab is reserved for a future Phase.</p>
          </div>
        )}
      </main>

      <nav className="nav-tabs">
        {tabs.map(({ name, icon: Icon }) => (
          <button key={name} className={tab === name ? 'active' : ''} onClick={() => { setTab(name); setStatus(''); setError(''); }}>
            <Icon size={17} /><span>{name}</span>
          </button>
        ))}
      </nav>

      {manualOpen && (
        <div className="modal-backdrop">
          <form className="modal" onSubmit={saveManual}>
            <h2>Manual capture</h2>
            <label>Post text<textarea required rows={5} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} /></label>
            <label>Author name (optional)<input value={draft.authorName ?? ''} onChange={(event) => setDraft({ ...draft, authorName: event.target.value })} /></label>
            <label>Company name (optional)<input value={draft.companyName ?? ''} onChange={(event) => setDraft({ ...draft, companyName: event.target.value })} /></label>
            <label>Post permalink (optional)<input type="url" value={draft.originalUrl} onChange={(event) => setDraft({ ...draft, originalUrl: event.target.value })} /></label>
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={() => setManualOpen(false)}>Cancel</button><button className="primary-button" type="submit">Save capture</button></div>
          </form>
        </div>
      )}

      {editing && (
        <div className="modal-backdrop">
          <form className="modal" onSubmit={async (event) => { event.preventDefault(); await updateOpportunity(editing); setEditing(null); await refresh(); setStatus('Opportunity updated.'); }}>
            <h2>Edit capture</h2>
            <label>Post text<textarea required rows={5} value={editing.text} onChange={(event) => setEditing({ ...editing, text: event.target.value })} /></label>
            <label>Author name<input value={editing.authorName ?? ''} onChange={(event) => setEditing({ ...editing, authorName: event.target.value || undefined })} /></label>
            <label>Company name<input value={editing.companyName ?? ''} onChange={(event) => setEditing({ ...editing, companyName: event.target.value || undefined })} /></label>
            <label>Post permalink (optional)<input type="url" value={editing.originalUrl ?? ''} onChange={(event) => setEditing({ ...editing, originalUrl: event.target.value.trim() || undefined })} /></label>
            <label>Classification<select value={editing.category} onChange={(event) => setEditing({ ...editing, category: event.target.value as OpportunityType })}><option value={editing.category}>{editing.category}</option></select></label>
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={() => setEditing(null)}>Cancel</button><button className="primary-button" type="submit">Save changes</button></div>
          </form>
        </div>
      )}
    </div>
  );
}

function OpportunityList({ items, compact = false, onEdit, onDelete }: {
  items: Opportunity[];
  compact?: boolean;
  onEdit?: (item: Opportunity) => void;
  onDelete?: (id: string) => void;
}) {
  return <div className="opportunity-list">{items.map((item) => (
    <article className="opportunity-card" key={item.id}>
      <div className="card-meta"><span className="category">{item.category}</span>{item.companyName && <span>{item.companyName}</span>}</div>
      <p>{item.text}</p>
      <div className="card-footer"><span>{item.authorName ?? 'Author unavailable'}</span>{!compact && <div className="card-actions">
        {onEdit && <button onClick={() => onEdit(item)} title="Edit"><Pencil size={15} /></button>}
        {onDelete && <button onClick={() => onDelete(item.id)} title="Delete"><Trash2 size={15} /></button>}
      </div>}</div>
    </article>
  ))}</div>;
}
