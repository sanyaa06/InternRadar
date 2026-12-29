import { COMPANY_CATEGORIES, radarApi, type CompanyCategory } from '@/src/intelligence/companyRadar';
import { DailyRadar, DailyRadarSummary } from './DailyRadar';
import { PanelDialog } from './PanelDialog';
import { ContactIntelligence } from './ContactIntelligence';
import { CompanyResearch } from './CompanyResearch';
import { Contribution } from './Contribution';
import { normalizeLinkedInProfile } from '@/src/extraction/linkedin';
import { fromOpportunity } from '@/src/storage/applicationViews';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, Bookmark, Inbox, Radar as RadarIcon, Search, Trash2,
  Pencil, Plus, RefreshCw, CheckCircle2, AlertCircle,
} from 'lucide-react';
import type { Opportunity, OpportunityType } from '@/src/types/opportunity';
import { OPPORTUNITY_TYPES } from '@/src/types/opportunity';
import { deleteOpportunity, getOpportunities, reprocessStoredOpportunity, saveOpportunity, updateOpportunity, updateOpportunityIf } from '@/src/storage/opportunities';
import {
  createPickerActivationMessage,
  createPickerCancellationMessage,
  createSetPickerDebugMessage,
  isLinkedInTab,
  canConnectLinkedIn,
  linkedInConnectionFailure,
  registerLinkedInSelectionListener,
  type ActiveLinkedInTab,
} from '@/src/utils/picker';
import { filterAndSortOpportunities } from '@/src/intelligence/search';
import { checkBackendHealth } from '@/src/intelligence/backendClient';
import { formatStipend, publicUrl, warningSeverity } from '@/src/intelligence/quality';
import { ApplicationEditor, Tracker, useApplications } from './Tracker';
import { Discover, startupDraft } from './Discover';
import { WellfoundAssistant } from './WellfoundAssistant';
import { ASSISTANT_HANDOFF, openWorkspace, popupSource, readRoute, routeQuery,
  type AssistantHandoff, type CompanyTab, type Destination, type Route } from '@/src/ui/navigation';
import { CaptureRows } from '@/src/ui/CaptureRows';
import { IconButton } from '@/src/ui/Primitives';
import { WorkspaceNav, Today, ContactsLibrary, WorkspaceSettings } from './WorkspaceViews';
import { CareerSetup } from './CareerSetup';
import { useCareerProfile } from '@/src/storage/careerProfile';
import { extractSelection, PENDING_SELECTION, type PendingSelection } from '@/src/intelligence/selectionCapture';
import { isValidAdvertisedRoleTitle } from '@/src/intelligence/extractOpportunity';
import type { ApplicationDraft } from '@/src/types/application';
import { GmailInbox } from './GmailInbox';
import { ComposeEmailButton, useComposer } from './OutreachComposer';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates, importLinkedInCompanies,
  type ImportedLinkedInCompany, type LinkedInCompanyCandidate } from '@/src/intelligence/linkedinSignals';
import { radarCapture, buildManualCaptureDraft, classifyEmployment, importCapturedCompany, isSupportedCaptureUrl, wellfoundListingKey,
  type SourceCaptureDraft, type CaptureType, type EmploymentType } from '@/src/intelligence/sourceCapture';

type TabName = Destination;

type ConnectionState = 'checking' | 'connected' | 'disconnected' | 'not-linkedin';

interface PingResponse {
  ok: boolean;
  ready?: boolean;
}

interface SelectedDraft {
  text: string;
  authorName?: string;
  authorProfileUrl?: string;
  linkedInAuthor?: Opportunity['linkedInAuthor'];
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
  { name: 'Discover', icon: Search },
  { name: 'Tracker', icon: CheckCircle2 },
  { name: 'Inbox', icon: Inbox },
];

const EMPTY_DRAFT = { text: '', authorName: '', companyName: '', originalUrl: '' };
const selectionReviewKey = (id: string) => `internradar_selection_review:${id}`;

export default function App({ workspace = false }: { workspace?: boolean }) {
  const openComposer = useComposer();
  const [initialRoute] = useState(() => readRoute(window.location.search, workspace ? 'Today' : 'Radar'));
  const [savedClassification, setSavedClassification] = useState<CompanyCategory | ''>('');
  const [companyCategories, setCompanyCategories] = useState<Record<string, CompanyCategory>>({});
  const [tab, setTab] = useState<TabName>(initialRoute.page);
  const [setup, setSetup] = useState(Boolean(initialRoute.setup));
  const careerProfile = useCareerProfile(workspace);
  const [opportunityId, setOpportunityId] = useState(initialRoute.opportunity);
  const [applicationId, setApplicationId] = useState(initialRoute.application);
  const [companyTab, setCompanyTab] = useState<CompanyTab>(initialRoute.companyTab ?? 'Overview');
  const [sourceFilter, setSourceFilter] = useState('All');
  const [employmentFilter, setEmploymentFilter] = useState('All');
  const [signalFilter, setSignalFilter] = useState('All');
  const seenHandoff = useRef('');
  const openedComposer = useRef(false);
  const content = useRef<HTMLElement>(null);
  const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [activeUrl, setActiveUrl] = useState(initialRoute.listing);
  const activePage = useRef("");
  const revision = useRef(0);
  const radar = activeUrl === undefined ? undefined : radarCapture(activeUrl, browser.runtime.getURL?.('/'));
  const [savedCapture, setSavedCapture] = useState<Opportunity>();
  const [manualOpen, setManualOpen] = useState(false);
  const [manualCapture, setManualCapture] = useState<SourceCaptureDraft>(() => buildManualCaptureDraft(''));
  const [selection, setSelection] = useState<PendingSelection>();
  const [selectionDraft, setSelectionDraft] = useState<SourceCaptureDraft>();
  const [selectionSaving, setSelectionSaving] = useState(false);
  const [selectionAI, setSelectionAI] = useState(false);
  const [selectionProvider, setSelectionProvider] = useState<'gemini' | 'groq'>('gemini');
  const [selectionConsent, setSelectionConsent] = useState(false);
  const showingSelection = Boolean(selectionDraft);
  const selectionDetails = useMemo(() => showingSelection && selection?.text ? extractSelection(selection) : undefined, [selection, showingSelection]);
  const universalCapture = selectionDraft ?? manualCapture;
  const setUniversalCapture = (update: SourceCaptureDraft | ((draft: SourceCaptureDraft) => SourceCaptureDraft)) => {
    if (selectionDraft) setSelectionDraft(current => current && (typeof update === 'function' ? update(current) : update));
    else setManualCapture(update);
  };
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'All' | OpportunityType>('All');
  const [editing, setEditing] = useState<Opportunity | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('checking');
  const [connectionFailure, setConnectionFailure] = useState<ReturnType<typeof linkedInConnectionFailure> | 'unsupported'>();
  const [selectedPreview, setSelectedPreview] = useState<SelectedDraft | null>(null);
  const [pickerActive, setPickerActive] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  const [automaticAI, setAutomaticAI] = useState(false);
  const [tracking, setTracking] = useState<Opportunity | null>(null);
  const [startupOutreach, setStartupOutreach] = useState<ApplicationDraft>();
  const [importedCompanies, setImportedCompanies] = useState<ImportedLinkedInCompany[]>([]);
  const [openCompanyId, setOpenCompanyId] = useState(initialRoute.company);
  useEffect(() => {
    if (tab !== 'Saved') return;
    let active = true;
    void radarApi<Record<string, CompanyCategory>>('/company-categories').then(value => {
      if (active) setCompanyCategories(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [tab]);
  const applicationState = useApplications();
  const navigate = (route: Route) => {
    setTab(route.page);
    setSetup(Boolean(route.setup));
    setOpenCompanyId(route.company);
    setCompanyTab(route.companyTab ?? 'Overview');
    setOpportunityId(route.opportunity);
    setApplicationId(route.application);
    if (workspace && route.listing) setActiveUrl(route.listing);
    setStatus('');
    setError('');
    content.current?.scrollTo?.(0, 0);
    if (workspace) window.history.replaceState(null, '', `?${routeQuery(route)}`);
    if (route.composer) openComposer({}, true, route.draft);
  };
  const [savedTools, setSavedTools] = useState<{ opportunity: string; section: 'Contacts' | 'Research' | 'Contribution'; companyId: string; author?: boolean }>();
  async function openSavedTool(item: Opportunity, section: 'Contacts' | 'Research' | 'Contribution', author = false) {
    const draft = fromOpportunity(item);
    const url = publicUrl(item.originalUrl ?? item.sourcePageUrl ?? '');
    const hiring = item.structured.hiringCompanyName;
    const captured = item.linkedInAuthor && item.originalUrl && draft.company
      ? await importLinkedInCompanies({ ...item, text: item.rawText ?? item.text }, [{
        name: draft.company, role: 'Hiring organization', evidence: hiring?.evidence[0] ?? item.text,
      }], classifyLinkedInSignal(item.rawText ?? item.text))
      : [];
    const imported = item.startupId || captured[0]?.companyId || (draft.company && url
      ? (await importCapturedCompany({ ...buildManualCaptureDraft(url), company: draft.company, companyWebsite: draft.companyWebsite }))?.companyId
      : undefined);
    if (!imported) { setError('Add a company name and source URL, or open the linked company, to use this action.'); return; }
    if (!item.startupId) {
      await updateOpportunityIf(item.id, current => !current.startupId, current => ({ ...current, startupId: imported }));
      await refresh();
    }
    setSavedTools({ opportunity: item.id, section, companyId: imported, author });
  }
  const showCompany = (id: string, section: CompanyTab = 'Overview') => navigate({ page: 'Discover', company: id, companyTab: section });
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
    try {
      setOpportunities(await getOpportunities());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load saved opportunities.');
    } finally {
      setLoading(false);
    }
  };

  const probeLinkedIn = async (tabId: number): Promise<ReturnType<typeof linkedInConnectionFailure> | undefined> => {
    try {
      const response = await browser.tabs.sendMessage(tabId, { type: 'PING_LINKEDIN_CONTENT' }) as PingResponse;
      return response?.ok && response.ready !== false ? undefined : 'no-response' as const;
    } catch (caught) {
      return linkedInConnectionFailure(caught);
    }
  };

  const reconnectLinkedIn = async (tab: ActiveLinkedInTab & { id: number }, force = false) => {
    const page = tab.url ?? '';
    const request = revision.current;
    if (!canConnectLinkedIn(page)) {
      setConnectionFailure('unsupported');
      setConnectionState('disconnected');
      return false;
    }
    let failure: Awaited<ReturnType<typeof probeLinkedIn>> = await probeLinkedIn(tab.id);
    if (failure || force) {
      try {
        const injection = await browser.runtime.sendMessage({ type: 'REINJECT_LINKEDIN_CONTENT', tabId: tab.id }) as
          { ok?: boolean; reason?: string } | undefined;
        if (!injection?.ok) failure = linkedInConnectionFailure(injection?.reason ?? '');
        else {
          for (let retry = 0; retry < 3; retry += 1) {
            failure = await probeLinkedIn(tab.id);
            if (!failure) break;
            await new Promise(resolve => window.setTimeout(resolve, 100));
          }
        }
      } catch (caught) {
        failure = linkedInConnectionFailure(caught);
      }
    }
    if (revision.current !== request) return false;
    setConnectionFailure(failure);
    setConnectionState(failure ? 'disconnected' : 'connected');
    return !failure;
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
    const request = ++revision.current;
    try {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true }) as ActiveLinkedInTab[];
      if (request !== revision.current) return;
      const url = activeTab?.url ?? '';
      const key = JSON.stringify([activeTab?.id, url]);
      if (key !== activePage.current) {
        activePage.current = key;
        setActiveUrl(url);
        setManualCapture(buildManualCaptureDraft(isSupportedCaptureUrl(url) ? url : ''));
        setManualOpen(false);
        setSelectedPreview(null);
        setSavedCapture(undefined);
        setImportedCompanies([]);
        setError('');
        setStatus('');
      }
      if (!isLinkedInTab(activeTab)) {
        activeLinkedInTabId.current = null;
        setPickerActive(false);
        setSelectedPreview(null);
        setConnectionState('not-linkedin');
        return;
      }
      activeLinkedInTabId.current = activeTab.id;
      const failure = canConnectLinkedIn(url) ? await probeLinkedIn(activeTab.id) : 'unsupported';
      if (request === revision.current) {
        setConnectionFailure(failure);
        setConnectionState(failure ? 'disconnected' : 'connected');
      }
    } catch (caught) {
      if (request !== revision.current) return;
      activeLinkedInTabId.current = null;
      setConnectionFailure(linkedInConnectionFailure(caught));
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

    if (!(await reconnectLinkedIn(activeTab))) {
      setPickerActive(false);
      return;
    }
    try {
      await browser.tabs.sendMessage(activeTab.id, createSetPickerDebugMessage(debugMode));
      const response = await browser.tabs.sendMessage(activeTab.id, createPickerActivationMessage()) as PingResponse;
      if (!response?.ok || !response.ready) throw new Error('LinkedIn did not accept picker activation.');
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
    if (!workspace) void refreshConnectionStatus();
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

    const onUpdated: Parameters<typeof browser.tabs.onUpdated.addListener>[0] = (tabId, change, updated) => {
      if (updated.active && (change.url !== undefined || tabId === activeLinkedInTabId.current)) void refreshConnectionStatus();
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
    if (!workspace) {
      browser.tabs.onActivated.addListener(onActivated);
      browser.tabs.onUpdated.addListener(onUpdated);
      browser.tabs.onRemoved.addListener(onRemoved);
    }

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
  }, [debugMode, workspace]);

  useEffect(() => {
    if (initialRoute.composer && !openedComposer.current) {
      openedComposer.current = true;
      openComposer({}, true, initialRoute.draft);
    }
  }, [initialRoute, openComposer]);

  useEffect(() => {
    if (workspace || !browser.storage.session) return;
    let active = true;
    const apply = async (handoff?: AssistantHandoff) => {
      if (!handoff || seenHandoff.current === handoff.id) return;
      const [current] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!active || current?.id !== handoff.tabId || current.windowId !== handoff.windowId || current.url !== handoff.url
        || seenHandoff.current === handoff.id) return;
      seenHandoff.current = handoff.id;
      navigate(handoff.route);
      if (handoff.pick) void startPicker();
      const session = browser.storage.session;
      const saved = (await session.get(ASSISTANT_HANDOFF))[ASSISTANT_HANDOFF] as AssistantHandoff | undefined;
      if (saved?.id === handoff.id) await session.remove(ASSISTANT_HANDOFF);
    };
    const changed: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === 'session' && changes[ASSISTANT_HANDOFF]) void apply(changes[ASSISTANT_HANDOFF].newValue as AssistantHandoff).catch(() => undefined);
    };
    browser.storage.onChanged.addListener(changed);
    void browser.storage.session.get(ASSISTANT_HANDOFF).then(value => apply(value[ASSISTANT_HANDOFF] as AssistantHandoff)).catch(() => undefined);
    return () => { active = false; browser.storage.onChanged.removeListener(changed); };
  }, [workspace]);

  useEffect(() => {
    const storage = browser.storage.session;
    if (!storage) return;
    let version = 0;
    const apply = async (pending?: PendingSelection) => {
      const current = version;
      const previous = pending ? (await storage.get(selectionReviewKey(pending.id)))[selectionReviewKey(pending.id)] as SourceCaptureDraft | undefined : undefined;
      if (version !== current) return;
      setSelection(pending);
      setSelectionConsent(false);
      setSelectionDraft(previous ?? (pending?.policy === 'local' && pending.text ? extractSelection(pending).draft : undefined));
      if (pending && !workspace) {
        setTab('Radar');
        setError('');
      }
    };
    const changed: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'session' || !changes[PENDING_SELECTION]) return;
      version++;
      void apply(changes[PENDING_SELECTION].newValue as PendingSelection | undefined).catch(() => undefined);
    };
    browser.storage.onChanged.addListener(changed);
    void storage.get(PENDING_SELECTION).then(value => {
      if (!version) apply(value[PENDING_SELECTION] as PendingSelection | undefined);
    }).catch(() => undefined);
    return () => { version++; browser.storage.onChanged.removeListener(changed); };
  }, [workspace]);

  useEffect(() => {
    if (selection && selectionDraft && browser.storage.session?.set) {
      void browser.storage.session.set({ [selectionReviewKey(selection.id)]: selectionDraft }).catch(() => undefined);
    }
  }, [selection, selectionDraft]);

  const discardSelection = async (id: string) => {
    const pending = (await browser.storage.session.get(PENDING_SELECTION))[PENDING_SELECTION] as PendingSelection | undefined;
    if (pending?.id === id) await browser.storage.session.remove(PENDING_SELECTION);
    await browser.storage.session.remove(selectionReviewKey(id));
  };

  const improveSelection = async (pending: PendingSelection) => {
    if (!selectionConsent || selectionAI) return;
    setSelectionAI(true);
    setError('');
    try {
      const response = await fetch('http://127.0.0.1:8000/api/v1/intelligence/selection', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ text: pending.text, provider: selectionProvider, consent: true }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Selection enrichment failed.');
      const current = (await browser.storage.session.get(PENDING_SELECTION))[PENDING_SELECTION] as PendingSelection | undefined;
      if (current?.id !== pending.id) return;
      setSelectionDraft(draft => {
        if (!draft) return draft;
        const next = { ...draft };
        for (const key of ['company', 'role', 'location', 'workMode', 'compensation', 'requirements', 'duration',
          'technicalSkills', 'preferredSkills', 'applicationInstructions', 'productDescription', 'industry'] as const) {
          const value = result[key];
          if (next[key] || typeof value !== 'string' || !pending.text.includes(value)) continue;
          if (key === 'role' && (draft.captureType !== 'Opportunity' || !isValidAdvertisedRoleTitle(value))) continue;
          if (key === 'company' && selectionDetails?.candidates.length && selectionDetails.candidates.length > 1) continue;
          next[key] = value;
        }
        return next;
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Start the local backend and try again.');
    } finally {
      setSelectionAI(false);
    }
  };

  const filtered = useMemo(() => filterAndSortOpportunities(opportunities, {
    search,
    companyType: companyTypeFilter,
    category: filter,
    technicalDomain: domainFilter,
    workMode: workModeFilter,
    industry: industryFilter,
    confidence: confidenceFilter,
    sort,
  }).filter(item => (sourceFilter === 'All' || (item.source ?? (item.originalUrl?.includes('linkedin.com') ? 'LinkedIn' : 'Manual')) === sourceFilter)
    && (employmentFilter === 'All' || (item.employmentType ?? (item.category === 'Internship opening' ? 'Internship' : 'Unknown')) === employmentFilter)
    && (signalFilter === 'All' || (signalFilter === 'Startup leads'
      ? item.captureType === 'Company profile' || item.category === 'Startup announcement'
      : signalFilter === 'Historical internships' ? /historical internship|internship retrospective/i.test(item.signalCategory ?? '')
      : item.category === 'Technical experience' || /engineering or technical/i.test(item.signalCategory ?? '')))),
  [opportunities, search, companyTypeFilter, filter, domainFilter, workModeFilter, industryFilter, confidenceFilter, sort, sourceFilter, employmentFilter, signalFilter]);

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

    if (!(await reconnectLinkedIn({ id: activeTab.id, url: activeTab.url }))) return;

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
        const company = imported.length === 1 ? imported[0] : undefined;
        if (company && result?.opportunity) await updateOpportunityIf(result.opportunity.id, item => !item.startupId,
          item => ({ ...item, startupId: company.companyId }));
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
    if (selectionSaving) return;
    const page = activePage.current;
    if (!universalCapture.url.trim()) {
      setError('A source URL is required.');
      return;
    }
    if (!isSupportedCaptureUrl(universalCapture.url)) {
      setError('Enter a valid http or https source URL.');
      return;
    }
    const reviewed = selectionDraft ? selection : undefined;
    const selectedText = reviewed?.text || undefined;
    const text = selectedText ?? ([universalCapture.role, universalCapture.requirements, universalCapture.technicalSkills,
      universalCapture.applicationInstructions, universalCapture.notes, universalCapture.evidence]
      .filter(Boolean).join('\n').trim() || `${universalCapture.company || 'Company'} source captured from ${universalCapture.source}.`);
    const capture = {
      ...universalCapture,
      url: universalCapture.url.trim(),
      employmentType: universalCapture.employmentType ?? classifyEmployment(`${universalCapture.role ?? ''} ${universalCapture.requirements ?? ''}`),
    };
    const opportunityTypes = capture.captureType === 'Opportunity' || capture.captureType === 'Hiring signal';
    let result: Awaited<ReturnType<typeof saveOpportunity>> | undefined;
    setError('');
    if ((selectedText || !reviewed && radar?.kind === 'company') && !capture.company?.trim()) {
      setError('Enter a company name to save this startup.');
      return;
    }
    if (selectedText && opportunityTypes && !capture.role?.trim()) {
      setError('Enter the role or choose a startup lead or company signal.');
      return;
    }
    setSelectionSaving(true);
    try {
    if (reviewed ? opportunityTypes || !selectedText : radar?.kind !== 'company') {
      result = await saveOpportunity({
        text,
        companyName: capture.company?.trim() || undefined,
        sourceRole: capture.role?.trim() || undefined,
        selectionText: selectedText,
        sourceDuration: capture.duration,
        sourcePreferredSkills: capture.preferredSkills,
        sourceApplicationEmail: capture.applicationEmail,
        originalUrl: capture.url,
        sourcePageUrl: reviewed?.url ?? capture.url,
        capture: reviewed && selectedText ? { characterCount: selectedText.length, completeness: 'unknown', capturedAt: reviewed.capturedAt } : undefined,
        source: capture.source,
        captureType: capture.captureType,
        employmentType: capture.employmentType,
        location: capture.location,
        workMode: capture.workMode,
        compensation: capture.compensation,
        requirements: capture.requirements,
        technicalSkills: capture.technicalSkills,
        applicationInstructions: capture.applicationInstructions,
        companyWebsite: capture.companyWebsite,
        applicationSubmitted: capture.applicationSubmitted,
        sourceNotes: capture.notes,
        productDescription: capture.productDescription,
        industry: capture.industry,
        teamSize: capture.teamSize,
        ycBatch: capture.ycBatch,
        founders: capture.founders,
      });
    }
    let imported: ImportedLinkedInCompany[] = [];
    if (capture.company?.trim() && (capture.captureType === 'Company profile' || capture.captureType === 'Company signal' || capture.captureType === 'Networking lead' || opportunityTypes)) {
      const company = await importCapturedCompany(capture);
      if (company) imported = [{
        companyId: company.companyId,
        name: company.name,
        created: company.created,
        evidence: company.evidence,
        category: opportunityTypes && capture.employmentType === 'Internship' ? 'Internship announcement' : opportunityTypes && capture.employmentType === 'Full-time' ? 'Full-time hiring announcement' : 'General company mention',
        sourceUrl: company.sourceUrl,
      }];
    }
    if (!reviewed && page !== activePage.current) return;
    if (imported[0] && result?.opportunity) {
      const startupId = imported[0].companyId;
      await updateOpportunityIf(result.opportunity.id, item => !item.startupId, item => ({ ...item, startupId }));
    }
    setSavedCapture(opportunityTypes ? result?.opportunity : undefined);
    setImportedCompanies(imported);
    if (capture.company?.trim() && !imported.length) {
      setError('Could not link the company. Start the local backend and retry. Any saved opportunity will be reused.');
      if (reviewed) return;
    }
    setStatus([
      result?.saved ? (opportunityTypes ? 'Opportunity saved' : 'Page bookmarked') : result?.duplicate ? 'This source is already saved' : undefined,
      imported.length ? `${imported.length} company${imported.length === 1 ? '' : 's'} resolved in the library` : undefined,
    ].filter(Boolean).join(' · '));
    setManualOpen(false);
    if (reviewed) await discardSelection(reviewed.id);
    await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Capture could not be saved. Try again.');
    } finally {
      setSelectionSaving(false);
    }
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

  const captureForm = (
          <form className="modal" onSubmit={saveManual}>
            <h2 id="manual-capture-title">{selectionDraft ? 'Review selection' : manualOpen ? 'Manual source capture' : radar?.title}</h2>
            {selectionDraft && selection && <p>{selection.source}{selectionDetails && ` · ${selectionDetails.category}`}</p>}
            <label>Source URL<input type="url" required value={universalCapture.url} onChange={event => {
              const url = event.target.value;
              setUniversalCapture(previous => ({ ...previous, url }));
            }} /></label>
            {(selectionDraft || manualOpen || radar?.kind === 'manual') && <>{!selectionDraft && <label>Source<select value={universalCapture.source} onChange={event => setUniversalCapture(previous => ({ ...previous, source: event.target.value as SourceCaptureDraft['source'] }))}>
              {(['Wellfound', 'Y Combinator', 'Company careers', 'Manual company import', 'Manual opportunity import'] as const).map(source => <option key={source}>{source}</option>)}
            </select></label>}
            <label>Capture type<select value={universalCapture.captureType} onChange={event => setUniversalCapture(previous => ({ ...previous, captureType: event.target.value as CaptureType }))}>
              {(['Opportunity', 'Company profile', 'Company signal', 'Hiring signal', 'Networking lead'] as const).map(type => <option key={type} value={type}>{type === 'Company profile' ? 'Startup lead' : type}</option>)}
            </select></label></>}
            <label>Company name<input value={universalCapture.company ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, company: event.target.value }))} /></label>
            {!!selectionDetails?.candidates.length && selectionDetails.candidates.length > 1 && <div className="tracker-actions">
              <span>Choose the company for this record</span>
              {selectionDetails.candidates.map(candidate => <button type="button" className="secondary-button" key={candidate.name}
                onClick={() => setUniversalCapture(previous => ({ ...previous, company: candidate.name }))}>{candidate.name}</button>)}
            </div>}
            {(selectionDraft || radar?.kind !== 'company') && <><label>Role or area of interest<input value={universalCapture.role ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, role: event.target.value,
              employmentType: classifyEmployment(event.target.value) }))} /></label>
            <label>Employment type<select value={universalCapture.employmentType ?? 'Unknown'} onChange={event => setUniversalCapture(previous => ({ ...previous, employmentType: event.target.value as EmploymentType }))}>
              {(['Internship', 'Full-time', 'Full-time / Internship', 'Part-time', 'Contract', 'Unknown'] as const).map(type => <option key={type}>{type}</option>)}
            </select></label>
            <label>Work mode<input value={universalCapture.workMode ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, workMode: event.target.value }))} /></label>
            <label>Compensation<input value={universalCapture.compensation ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, compensation: event.target.value }))} /></label>
            <label>Requirements / skills<textarea rows={3} value={universalCapture.requirements ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, requirements: event.target.value }))} /></label>
            <label>Technical skills<input value={universalCapture.technicalSkills ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, technicalSkills: event.target.value }))} placeholder="Comma-separated, as published" /></label>
            <label>Application instructions<textarea rows={2} value={universalCapture.applicationInstructions ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, applicationInstructions: event.target.value }))} /></label>
            </>}
            <label>Location<input value={universalCapture.location ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, location: event.target.value }))} /></label>
            <label>Company website<input type="url" value={universalCapture.companyWebsite ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, companyWebsite: event.target.value }))} /></label>
            {(selectionDraft || universalCapture.source === 'Y Combinator' && universalCapture.captureType === 'Company profile') && <details><summary>Additional listing and company details</summary>
              {selectionDraft && <><label>Preferred skills<input value={universalCapture.preferredSkills ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, preferredSkills: event.target.value }))} /></label>
              <label>Duration<input value={universalCapture.duration ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, duration: event.target.value }))} /></label>
              <label>Application email<input type="email" value={universalCapture.applicationEmail ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, applicationEmail: event.target.value }))} /></label></>}
              <label>Product description<textarea rows={2} value={universalCapture.productDescription ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, productDescription: event.target.value }))} /></label>
              <label>Industry<input value={universalCapture.industry ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, industry: event.target.value }))} /></label>
              <label>Team size<input type="number" min={1} max={1000000} value={universalCapture.teamSize ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, teamSize: event.target.value ? Number(event.target.value) : undefined }))} /></label>
              <label>YC batch<input value={universalCapture.ycBatch ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, ycBatch: event.target.value }))} placeholder="For example, W25 — not a funding stage" /></label>
              <label>Founders<input value={universalCapture.founders ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, founders: event.target.value }))} /></label>
            </details>}
            <label>Personal notes<textarea rows={3} value={universalCapture.notes ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, notes: event.target.value }))} /></label>
            <label>Permitted source evidence<textarea rows={3} value={universalCapture.evidence ?? ''} onChange={event => setUniversalCapture(previous => ({ ...previous, evidence: event.target.value }))} /></label>
            {radar?.kind !== 'company' && <label><input type="checkbox" checked={!!universalCapture.applicationSubmitted} onChange={event => setUniversalCapture(previous => ({ ...previous, applicationSubmitted: event.target.checked }))} /> I confirmed that I submitted an application</label>}
            {selectionDraft && selection?.text && <details><summary>Original selected text</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{selection.text}</pre></details>}
            {selectionDraft && selection?.text && (!selectionDraft.company || !selectionDraft.role || !selectionDraft.requirements) && <details>
              <summary>Improve extraction with AI</summary>
              <pre style={{ whiteSpace: 'pre-wrap' }}>{selection.text}</pre>
              <label>Provider<select value={selectionProvider} onChange={event => {
                setSelectionProvider(event.target.value as 'gemini' | 'groq');
                setSelectionConsent(false);
              }}><option value="gemini">Gemini</option><option value="groq">Groq</option></select></label>
              <label><input type="checkbox" checked={selectionConsent} onChange={event => setSelectionConsent(event.target.checked)} /> Share this exact selection with the chosen provider</label>
              <button type="button" className="secondary-button" disabled={!selectionConsent || selectionAI}
                onClick={() => void improveSelection(selection)}>Improve extraction with AI</button>
            </details>}
            {selectionDraft && error && <p role="alert">{error}</p>}
            <div className={selectionDraft ? 'modal-actions selection-actions' : 'modal-actions'}>
              {selectionDraft && selection && <button type="button" className="secondary-button" disabled={selectionSaving}
                onClick={() => void discardSelection(selection.id)}>Discard</button>}
              {manualOpen && !selectionDraft && <button type="button" className="secondary-button" onClick={() => setManualOpen(false)}>Cancel</button>}
              <button className="primary-button" type="submit" disabled={selectionSaving}>{selectionDraft ? 'Save capture' : manualOpen ? 'Bookmark page' : radar?.title}</button>
            </div>
          </form>
  );

  return (
    <div className={workspace ? 'app-shell workspace-shell' : 'app-shell assistant-shell'}>
      {workspace && <WorkspaceNav current={tab} onNavigate={page => navigate({ page })} />}
      <header className="topbar">
        <div>
          <div className="wordmark">internradar</div>
          <h1>{tab}</h1>
        </div>
        <div className="topbar-actions">
          <IconButton label="Refresh captures" onClick={() => void refresh()}><RefreshCw size={16} /></IconButton>
          {!workspace && <IconButton label="Open full workspace" onClick={() => void openWorkspace({
            page: tab === 'Radar' && !wellfoundListingKey(activeUrl ?? '') ? 'Today' : tab, company: tab === 'Discover' ? openCompanyId : undefined,
            companyTab, opportunity: tab === 'Saved' ? opportunityId : undefined, application: tab === 'Tracker' ? applicationId : undefined,
            listing: tab === 'Radar' ? activeUrl : undefined,
          }).catch(() => setError('Could not open the workspace.'))}><ArrowUpRight size={17} /></IconButton>}
        </div>
      </header>

      <main className="content" ref={content}>
        {tab === 'Today' && <>
          {careerProfile && careerProfile.profile.career.onboarding_status !== 'completed' && <section className="career-invitation">
            <h2>{careerProfile.existing || opportunities.length || applicationState.records.length ? 'Complete your career profile' : 'Find work worth doing'}</h2>
            <p>Set your career preferences to personalize discovery and outreach.</p>
            <button className="secondary-button" onClick={() => navigate({ page: 'My profile', setup: true })}>
              {careerProfile.profile.career.onboarding_status === 'in_progress' ? 'Resume setup' : 'Complete setup'}</button>
          </section>}
          {workspace ? <DailyRadar records={applicationState.records} onOpen={showCompany} onTrack={setStartupOutreach}
            onEditProfile={() => navigate({ page: 'My profile' })} /> : <DailyRadarSummary />}
          <Today opportunities={opportunities} records={applicationState.records} onNavigate={navigate} pendingCapture={!!selection} />
        </>}
        {tab === 'Contacts' && <ContactsLibrary onCompany={showCompany} />}
        {tab === 'My profile' && <CareerSetup key={String(setup)} setup={setup} exit={() => navigate({ page: 'Today' })} />}
        {tab === 'Settings' && <WorkspaceSettings profileOnly={false} records={applicationState.records}
          backendStatus={backendStatus} automaticAI={automaticAI} onAutomaticAI={enabled => {
            setAutomaticAI(enabled);
            void browser.storage.local.set({ internradar_auto_ai: enabled });
          }} />}
        {status && <div className="notice success" role="status"><CheckCircle2 size={16} />{status}</div>}
        {!!importedCompanies.length && tab === 'Radar' && <section className="selected-preview">
          <strong>Captured startup company{importedCompanies.length === 1 ? '' : 's'}</strong>
          {importedCompanies.map(company => <article className="capture-company-result" key={company.companyId}>
            <p>{company.name} · {company.created ? 'Added to company library' : 'Matched existing company'} · {company.category}</p>
            <p>{company.evidence}</p>
            <div className="tracker-actions">
              <button className="primary-button" onClick={() => showCompany(company.companyId)}>Open company</button>
              <button className="secondary-button" onClick={() => showCompany(company.companyId, 'Research')}>Research company</button>
              <button className="secondary-button" onClick={() => showCompany(company.companyId, 'Contacts')}>Find people and emails</button>
              {!savedCapture && <button className="secondary-button" onClick={() => setStartupOutreach(startupDraft({
                id: company.companyId, name: company.name, source_url: company.sourceUrl,
              }))}>Track application</button>}
              {!savedCapture && <button className="secondary-button" onClick={() => openComposer({
                company: company.name, companyId: company.companyId, startupId: company.companyId,
                advertised: company.category === 'Internship announcement',
                purpose: company.category === 'Internship announcement' ? 'Advertised internship' : 'Speculative outreach',
                linkedinPostText: selectedPreview?.text,
                linkedinPostUrl: selectedPreview?.originalUrl,
                linkedinAuthor: selectedPreview?.authorName,
                linkedinPublishedAt: selectedPreview?.publishedAt,
                linkedinSignalCategory: company.category,
                linkedinEvidence: [company.evidence],
              })}>Prepare supplementary outreach</button>}
            </div>
          </article>)}
        </section>}
        {error && <div className="notice error" role="alert"><AlertCircle size={16} />{error}</div>}

        {(!workspace || tab === 'Radar') && (
          <section className="radar" hidden={tab !== 'Radar'}>
            {activeUrl && <p className="eyebrow">Current website · {popupSource(activeUrl, browser.runtime.getURL?.('/')).label}</p>}
            {radar?.kind === 'workspace' && <div className="tracker-actions">
              <button className="primary-button" onClick={() => navigate({ page: 'Today' })}>Today</button>
              <button className="secondary-button" onClick={() => navigate({ page: 'Saved' })}>Saved opportunities</button>
              <button className="secondary-button" onClick={() => navigate({ page: 'Tracker' })}>Tracker</button>
            </div>}
            {radar?.kind === 'guide'  && <div className="capture-card"><div><h2>{radar.title}</h2><p>{radar.hint}</p></div></div>}
            {activeUrl && wellfoundListingKey(activeUrl)
              ? <WellfoundAssistant key={wellfoundListingKey(activeUrl)} url={activeUrl} records={applicationState.records}
                onOpen={showCompany}
                onTrack={setStartupOutreach} onExisting={application => navigate({ page: 'Tracker', application })} />
              : radar && radar.kind !== 'guide' && radar.kind !== 'linkedin' && radar.kind !== 'workspace' && captureForm}
            {savedCapture && <div className="tracker-actions">
              <button className="primary-button" onClick={() => { navigate({ page: 'Saved', opportunity: savedCapture.id }); void openSavedTool(savedCapture, 'Contacts').catch(() => setError('Company tools could not be opened.')); }}>Find people and emails</button>
              <button className="secondary-button" onClick={() => setTracking(savedCapture)}>Track application</button>
              <button className="secondary-button" onClick={() => openComposer({ company: savedCapture.companyName,
                role: savedCapture.structured.roleTitles[0]?.title, opportunityId: savedCapture.id,
                companyId: importedCompanies[0]?.companyId, startupId: importedCompanies[0]?.companyId,
                purpose: savedCapture.applicationSubmitted ? 'Follow-up introduction after applying' : 'Speculative outreach',
              })}>Prepare supplementary outreach</button>
            </div>}
            {radar?.kind === 'linkedin' && <>
            <div className="capture-card">
              <div className="capture-icon"><RadarIcon size={22} /></div>
              <div>
                <h2>Capture this post</h2>
                <p>Select an individual LinkedIn post, then capture it.</p>
                <div className={`connection-status ${connectionState}`}>
                  <span />
                  {connectionState === 'connected' && 'LinkedIn connected'}
                  {connectionState === 'disconnected' && 'LinkedIn capture disconnected'}
                  {connectionState === 'checking' && 'Checking LinkedIn'}
                  {connectionState === 'not-linkedin' && 'Open a LinkedIn page'}
                </div>
                {connectionState === 'disconnected' && <div>
                  <p>{connectionFailure === 'unsupported' ? 'Open the LinkedIn feed, a post, search results, a profile, or Jobs to capture.'
                    : connectionFailure === 'access' ? 'Allow InternRadar access to LinkedIn in Chrome extension settings, then reload the page.'
                    : connectionFailure === 'reload' ? 'The extension context was reloaded. Reload the LinkedIn tab and reopen InternRadar.'
                    : connectionFailure === 'no-response' ? 'The LinkedIn capture script did not respond. Reconnect, or reload the LinkedIn tab after an extension update.'
                    : 'Could not reach the LinkedIn tab. Reload the page and try again.'}</p>
                  {connectionFailure !== 'unsupported' && <button className="secondary-button" onClick={() => {
                    void browser.tabs.query({ active: true, currentWindow: true }).then(([active]) => {
                      if (isLinkedInTab(active)) return reconnectLinkedIn(active, true);
                    }).catch(() => setError('Open the LinkedIn tab and reload it, then try again.'));
                  }}>Reconnect LinkedIn</button>}
                </div>}
              </div>
            </div>
            {selectedPreview ? (
              <div className="selected-preview">
                <div className="selected-preview-meta">
                  <strong>{selectedPreview.authorName ?? 'Original author unavailable'}</strong>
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
            <button className="primary-button" onClick={() => void captureCurrentPost()} disabled={!selectedPreview || (!saveAsOpportunity && !saveAsStartupLead && !saveAsCompanySignal)}><Plus size={17} />Capture post</button>
            <button className="secondary-button" onClick={() => {
              setDraft(EMPTY_DRAFT);
              void (async () => {
                try {
                  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
                  const url = active?.url && isSupportedCaptureUrl(active.url) ? active.url : '';
                  setUniversalCapture(url ? buildManualCaptureDraft(url) : buildManualCaptureDraft(''));
                } catch { setUniversalCapture(buildManualCaptureDraft('')); }
                setManualOpen(true);
              })();
            }}>Manual capture / bookmark</button>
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

            </>}
            <div className="section-heading"><h3>Recently captured</h3><button className="text-button" onClick={() => navigate({ page: 'Saved' })}>View all</button></div>
            {loading ? <div className="loading">Loading opportunities…</div> : opportunities.length === 0 ? (
              <div className="empty-state"><RadarIcon size={26} /><h3>No captures yet</h3><p>Use the capture action to save a source.</p></div>
            ) : <CaptureRows items={opportunities} recent onOpen={id => navigate({ page: 'Saved', opportunity: id })} />}
          </section>
        )}

        {tab === 'Saved' && (
          <section>
            {opportunityId && <nav className="saved-opportunity-nav" aria-label="Saved opportunity navigation">
              <button className="text-button" onClick={() => navigate({ page: 'Saved' })}>← All saved opportunities</button>
              {opportunities.filter(item => item.id === opportunityId && item.startupId).map(item =>
                <button key={item.id} className="secondary-button" onClick={() => showCompany(item.startupId!)}>Open company</button>)}
            </nav>}
            {!opportunityId && <>
            <div className="structured-controls">
              <label className="search-box"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search company, role, skills..." /></label>
              <div className="filter-grid">
                <select value={filter} onChange={(event) => setFilter(event.target.value as 'All' | OpportunityType)}>
                  <option value="All">All categories</option>
                  {OPPORTUNITY_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
                </select>
                <select aria-label="Company category" value={savedClassification} onChange={event => setSavedClassification(event.target.value as CompanyCategory | '')}>
                  <option value="">All company categories</option>
                  {COMPANY_CATEGORIES.map(category => <option key={category}>{category}</option>)}
                </select>
                <select aria-label="Source platform" value={sourceFilter} onChange={event => setSourceFilter(event.target.value)}>
                  {['All', 'LinkedIn', 'Wellfound', 'Y Combinator', 'Company careers', 'Manual'].map(value => <option key={value} value={value}>{value === 'All' ? 'All sources' : value}</option>)}
                </select>
                <select aria-label="Employment type" value={employmentFilter} onChange={event => setEmploymentFilter(event.target.value)}>
                  {['All', 'Internship', 'Full-time', 'Full-time / Internship', 'Part-time', 'Contract'].map(value => <option key={value} value={value}>{value === 'All' ? 'All employment types' : value}</option>)}
                </select>
                <select aria-label="Signal view" value={signalFilter} onChange={event => setSignalFilter(event.target.value)}>
                  {['All', 'Startup leads', 'Historical internships', 'Technical signals'].map(value => <option key={value} value={value}>{value === 'All' ? 'All signals' : value}</option>)}
                </select>
              </div>
              <details><summary>Advanced filters</summary><div className="filter-grid">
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
              </div></details>
              <div className="section-heading"><h3>Results</h3><span>{filtered.length}</span></div>
            </div>
            </>}
            {loading ? <div className="loading">Loading opportunities…</div> : !opportunityId && filtered.length === 0 ? (
              <div className="empty-state"><Bookmark size={26} /><h3>No saved opportunities</h3><p>{search || filter !== 'All' ? 'Try clearing the search or filter.' : 'Captured opportunities will appear here.'}</p></div>
            ) : !opportunityId ? (
              COMPANY_CATEGORIES.filter(category => !savedClassification || savedClassification === category).map(category => {
                const group = filtered.filter(item => (item.companyCategoryOverride || (item.startupId && companyCategories[item.startupId]) || 'Unknown') === category);
                return group.length ? <section key={category} aria-label={category}><h3>{category} · {group.length}</h3>
                  <CaptureRows items={group} onOpen={id => navigate({ page: 'Saved', opportunity: id })} />
                </section> : savedClassification ? <p key={category}>No saved captures in this category.</p> : null;
              })
            ) : (
              <>
              {!opportunities.some(item => item.id === opportunityId) && <p className="empty-state">This saved opportunity is unavailable.</p>}
              <OpportunityList
                items={opportunities.filter(item => item.id === opportunityId)}
                onTrack={setTracking}
                onTool={(item, section, author) => { void openSavedTool(item, section, author).catch(() => setError('Company tools could not be opened.')); }}
                onRetryAuthor={async item => {
                  const tabs = await browser.tabs.query({});
                  const original = item.originalUrl && publicUrl(item.originalUrl);
                  const tab = tabs.find(candidate => original && isLinkedInTab(candidate) &&
                    candidate.url && new URL(candidate.url).pathname === new URL(original).pathname);
                  if (!tab?.id || !await browser.runtime.sendMessage({ type: 'RETRY_LINKEDIN_AUTHOR', id: item.id, tabId: tab.id })) {
                    setError('Open the original LinkedIn post in a tab and try again, or enter its author profile URL.');
                    return;
                  }
                  await refresh();
                  setStatus('Original author profile verified.');
                }}
                onCorrectAuthor={async (item, value) => {
                  await updateOpportunityIf(item.id, () => true, current => ({ ...current, authorProfileUrl: value,
                    linkedInAuthor: { mentionedCompanies: [], repostAuthors: [], ...current.linkedInAuthor,
                      originalProfileVerified: false, profileSource: 'manual' } }));
                  await refresh();
                }}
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
                onDelete={async (id) => { if (!window.confirm('Delete this saved opportunity?')) return; await deleteOpportunity(id); await refresh(); navigate({ page: 'Saved' }); setStatus('Opportunity deleted.'); }}
                onReprocess={async (id) => { await reprocessStoredOpportunity(id); await refresh(); setStatus('Opportunity reprocessed.'); }}
                onAIAnalyze={async (id, force) => {
                  setStatus(force ? 'Forced AI reanalysis queued.' : 'AI analysis queued.');
                  const result = await browser.runtime.sendMessage({ type: 'AI_ANALYZE_OPPORTUNITY', opportunityId: id, force }) as { ok?: boolean; reason?: string };
                  if (!result?.ok) setError(result?.reason ?? 'AI analysis failed.');
                  await refresh();
                }}
              />
              {savedTools?.opportunity === opportunityId && opportunities.filter(item => item.id === opportunityId).map(item =>
                <section className="saved-company-tools" key={`${item.id}-${savedTools.section}-${savedTools.author}`} aria-label={savedTools.section}>
                  {savedTools.section === 'Contacts' && <ContactIntelligence initiallyOpen
                    draft={{ ...fromOpportunity(item), startupId: savedTools.companyId }} records={applicationState.records}
                    onTrack={setStartupOutreach}
                    authorLead={item.authorName && (savedTools.author || item.linkedInAuthor?.originalProfileVerified) &&
                        (!item.linkedInAuthor?.employer || item.linkedInAuthor.employer.toLowerCase() === fromOpportunity(item).company.toLowerCase())
                      ? { name: item.authorName, linkedin: item.linkedInAuthor?.originalProfileVerified ? item.authorProfileUrl : undefined } : undefined} />}
                  {savedTools.section === 'Research' && <CompanyResearch companyId={savedTools.companyId} onComplete={() => void refresh()} />}
                  {savedTools.section === 'Contribution' && <Contribution companyId={savedTools.companyId}
                    onResearch={() => setSavedTools({ ...savedTools, section: 'Research' })} />}
                </section>)}
              </>
            )}
          </section>
        )}

        {tab === 'Tracker' && <Tracker records={applicationState.records} opportunities={opportunities}
          loading={applicationState.loading} storageError={applicationState.error} applicationId={applicationId}
          onSelect={id => navigate({ page: 'Tracker', application: id })} />}
        {(tab === 'Discover' || tab === 'Watchlist') && <Discover key={tab} records={applicationState.records} onTrack={setStartupOutreach} openCompanyId={openCompanyId}
          watchlistOnly={tab === 'Watchlist'} companyTab={companyTab} onCompanyNavigate={(id, section) => {
            setOpenCompanyId(id);
            setCompanyTab(section);
            if (workspace) window.history.replaceState(null, '', `?${routeQuery({ page: tab, company: id, companyTab: section })}`);
          }}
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
        {!workspace && tab === 'Radar' && <DailyRadarSummary />}
      </main>

      {!workspace && <nav className="nav-tabs" aria-label="Main navigation">
        {tabs.map(({ name, icon: Icon }) => (
          <button key={name} className={tab === name ? 'active' : ''} aria-current={tab === name ? 'page' : undefined} onClick={() => navigate({ page: name })}>
            <Icon size={16} aria-hidden="true" /><span>{name}</span>
          </button>
        ))}
      </nav>}

      {tracking && <ApplicationEditor records={applicationState.records} opportunity={tracking}
        onClose={() => setTracking(null)} onCreated={() => { navigate({ page: 'Tracker' }); setStatus('Application tracking started.'); }} />}
      {startupOutreach && <ApplicationEditor records={applicationState.records} initialDraft={startupOutreach}
        onClose={() => setStartupOutreach(undefined)} onCreated={() => { navigate({ page: 'Tracker' }); setStatus('Application saved in Tracker.'); }} />}

      {selection && (!workspace || tab === 'Radar') ? <PanelDialog titleId="manual-capture-title" onDismiss={() => { if (!selectionSaving) void discardSelection(selection.id); }}>
        {selectionDraft ? captureForm : <div className="modal">
          <h2 id="manual-capture-title">Capture selected text</h2>
          <p>{selection.policy === 'restricted' ? 'This platform restricts collection. You can bookmark the URL and enter permitted facts.'
            : selection.policy === 'unsupported' ? 'Open an HTTP or HTTPS page to capture text.'
            : !selection.text ? 'Select text on the page and try again.'
            : 'Confirm that you have permission to capture and store this selection.'}</p>
          {selection.policy === 'confirm' && selection.text && <button className="primary-button" onClick={() => setSelectionDraft(extractSelection(selection).draft)}>I have permission · Review selection</button>}
          {selection.policy === 'restricted' && <button className="secondary-button"
            onClick={() => setSelectionDraft({ ...buildManualCaptureDraft(selection.url), captureType: 'Company profile' })}>Bookmark page</button>}
          <button className="secondary-button" onClick={() => void discardSelection(selection.id)}>Discard</button>
        </div>}
      </PanelDialog> : manualOpen && <PanelDialog titleId="manual-capture-title" onDismiss={() => setManualOpen(false)}>{captureForm}</PanelDialog>}

      {editing && (
        <PanelDialog titleId="edit-opportunity-title" onDismiss={() => setEditing(null)}>
          <form className="modal" onSubmit={async (event) => {
            event.preventDefault();
            const structured = editing.structured;
            const corrections = { ...editing.userCorrections };
            const previous = opportunities.find(item => item.id === editing.id);
            if (previous && previous.authorName !== editing.authorName) {
              corrections.authorName = editing.authorName ?? null;
            }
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
            {!editing.startupId && <label>Company category<select value={editing.companyCategoryOverride ?? ''} onChange={event =>
              setEditing({ ...editing, companyCategoryOverride: (event.target.value || undefined) as CompanyCategory | undefined })}>
              <option value="">Use available evidence</option>
              {COMPANY_CATEGORIES.map(category => <option key={category}>{category}</option>)}
            </select></label>}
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

function OpportunityList({ items, compact = false, onEdit, onDelete, onReprocess, onAIAnalyze, onRecapture, onTrack, onTool, onRetryAuthor, onCorrectAuthor, trackedCounts }: {
  items: Opportunity[];
  compact?: boolean;
  onEdit?: (item: Opportunity) => void;
  onDelete?: (id: string) => void;
  onReprocess?: (id: string) => void;
  onAIAnalyze?: (id: string, force?: boolean) => void;
  onRecapture?: (id: string) => void;
  onTrack?: (item: Opportunity) => void;
  onTool?: (item: Opportunity, section: 'Contacts' | 'Research' | 'Contribution', author?: boolean) => void;
  onRetryAuthor?: (item: Opportunity) => Promise<void>;
  onCorrectAuthor?: (item: Opportunity, value: string) => Promise<void>;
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
    const linkedIn = item.source === 'LinkedIn' || [item.originalUrl, item.sourcePageUrl].some(url =>
      isLinkedInTab({ id: 1, url }));
    const profile = (item.linkedInAuthor?.originalProfileVerified || item.linkedInAuthor?.profileSource === 'manual') && item.authorProfileUrl && publicUrl(item.authorProfileUrl);

    return <article className="opportunity-card structured-card" key={item.id}>
      <div className="card-meta"><span className="category">{item.category}</span><span>{new Date(item.capturedAt).toLocaleDateString()}</span></div>
      <h3 className="company-title">{company ?? roles[0] ?? item.category}</h3>
      {onTool && <div className="tracker-actions">
        <button className="primary-button" onClick={() => onTool(item, 'Contacts')}>Find people and emails</button>
        <button className="secondary-button" onClick={() => onTool(item, 'Research')}>Research company</button>
        <button className="secondary-button" onClick={() => onTool(item, 'Contribution')}>How can I contribute?</button>
      </div>}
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
      {linkedIn && <section aria-label="Original author" className="apply-section">
        <h4>Original author</h4>
        <p>{item.authorName && profile ? <>By <a href={profile} target="_blank" rel="noreferrer">{item.authorName}</a></> : item.authorName ? `By ${item.authorName} · Profile unverified` : 'Author unavailable'}{item.linkedInAuthor?.employer && ` · ${item.linkedInAuthor.employer}`}</p>
        {profile && <a href={profile} target="_blank" rel="noreferrer">{item.linkedInAuthor?.profileSource === 'manual' ? 'Open manually supplied profile' : 'Open author profile'}</a>}
        {!profile && item.authorName && <div className="tracker-actions">
          {onRetryAuthor && <button className="secondary-button" onClick={() => void onRetryAuthor(item).catch(() => undefined)}>Retry author detection</button>}
          {onTool && (!item.linkedInAuthor?.employer || item.linkedInAuthor.employer.toLowerCase() === fromOpportunity(item).company.toLowerCase())
            ? <button className="secondary-button" onClick={() => onTool(item, 'Contacts', true)}>Find author</button>
            : <a href={`https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${item.authorName} ${item.linkedInAuthor?.employer ?? ''}`)}`} target="_blank" rel="noreferrer">Find author</a>}
        </div>}
        {onCorrectAuthor && <details><summary>Correct author profile URL</summary><form onSubmit={event => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem('profile') as HTMLInputElement;
          const value = normalizeLinkedInProfile(input.value);
          input.setCustomValidity(value ? '' : 'Enter a LinkedIn person profile URL.');
          if (value) void onCorrectAuthor(item, value);
          else input.reportValidity();
        }}><label>LinkedIn profile URL<input required type="url" name="profile" defaultValue={profile || ''}
          onChange={event => event.currentTarget.setCustomValidity('')} /></label><button type="submit">Save profile URL</button></form></details>}
        {item.linkedInAuthor?.companyUrl && <a href={item.linkedInAuthor.companyUrl} target="_blank" rel="noreferrer">Original company author</a>}
        {item.linkedInAuthor?.repostAuthors.map((repost, index) => <p key={index}>
          {repost.commentary ? 'Repost commentary by' : 'Reposted by'} {repost.name || 'Unknown'}{repost.commentary && ` · ${repost.commentary}`}
        </p>)}
      </section>}
      {structure.recruitmentEvent && <p><strong>{structure.recruitmentEvent.name}</strong>
        {structure.recruitmentEvent.date && ` · ${structure.recruitmentEvent.date}`}
        {structure.recruitmentEvent.inferredYear && ' (year inferred)'}</p>}
      {!!structure.mentionedSkills?.length && <p><strong>Skills mentioned</strong> {values(structure.mentionedSkills).join(' · ')}</p>}
      <div className="structured-summary">
        {location && location.toLowerCase() !== workMode?.toLowerCase() && <span>{location}</span>}{workMode && workMode !== 'Unknown' && <span>{workMode}</span>}
        {duration && <span>{duration.replace(/\b(Months?|Weeks?|Days?)\b/g, word => word.toLowerCase())}</span>}{stipendText && <span>{stipendText}</span>}{deadline && <span>Deadline: {deadline}</span>}
        {typeof structure.startDate?.value === 'string' && <span>Starts: {structure.startDate.value}</span>}
      </div>
      {([['Required', structure.requiredSkills], ['Preferred', structure.preferredSkills], ['Eligibility', structure.eligibilityRequirements]] as const)
        .map(([label, fields]) => values(fields).length > 0 && <p key={label}><strong>{label}</strong> {values(fields).join(' · ')}</p>)}
      {structure.skillGroups?.map(group => <p key={group.evidence}><strong>{group.preferred ? 'Preferred · ' : ''}{group.type === 'any_of' ? `Any ${group.minimumRequired}` : 'All of'}</strong> {group.skills.join(' / ')}</p>)}
      {(emails.length > 0 || urls.length > 0 || methods.length > 0 || linkedIn || profile) && <section className="apply-section">
        <h4>How to apply</h4>
        {emails.map(email => <div key={email}>{email} <button type="button" onClick={event => {
          const button = event.currentTarget;
          void navigator.clipboard.writeText(email).then(() => { button.textContent = 'Copied'; }, () => { button.textContent = 'Copy failed'; });
        }}>Copy</button></div>)}
        {urls.map(url => <div key={url}><a href={url} target="_blank" rel="noreferrer">Open application · {new URL(url).hostname}</a></div>)}
        {methods.length > 0 && <p>{methods.join(' · ')}</p>}
        {instructions.map(instruction => <p key={instruction}>{instruction}</p>)}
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
      <div className="card-footer"><span>{!linkedIn && item.authorName ? `By ${item.authorName}` : ''}</span>{!compact && <div className="card-actions">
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
