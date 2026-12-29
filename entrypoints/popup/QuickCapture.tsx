import { useEffect, useState } from 'react';
import { ArrowUpRight, PanelRight, Radar } from 'lucide-react';
import { getOpportunities } from '@/src/storage/opportunities';
import type { Opportunity } from '@/src/types/opportunity';
import { Button, IconButton } from '@/src/ui/Primitives';
import { CaptureRows } from '@/src/ui/CaptureRows';
import { openAssistant, openWorkspace, popupSource } from '@/src/ui/navigation';
import { useCareerProfile } from '@/src/storage/careerProfile';

export function QuickCapture() {
  const [tab, setTab] = useState<{ id: number; windowId: number; url?: string }>();
  const [items, setItems] = useState<Opportunity[]>([]);
  const [error, setError] = useState('');
  const profile = useCareerProfile();
  useEffect(() => {
    let active = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void getOpportunities().then(values => { if (active && current === revision) setItems(values); })
        .catch(() => { if (active && current === revision) setError('Could not load saved captures.'); });
    };
    void browser.tabs.query({ active: true, currentWindow: true }).then(([value]) => {
      if (active && value?.id !== undefined) setTab({ id: value.id, windowId: value.windowId, url: value.url });
    }).catch(() => { if (active) setError('Could not read the current tab.'); });
    refresh();
    const update: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === 'local' && changes.internradar_opportunities) refresh();
    };
    browser.storage.onChanged.addListener(update);
    return () => { active = false; browser.storage.onChanged.removeListener(update); };
  }, []);
  const source = popupSource(tab?.url, browser.runtime.getURL?.('/'));
  const assistant = (pick = false) => {
    if (!tab) return;
    void openAssistant(tab, { page: 'Radar' }, pick).then(() => window.close())
      .catch(() => setError('Could not open the side panel. Open InternRadar from Chrome’s side panel menu.'));
  };
  const workspace = (opportunity?: string) => {
    void openWorkspace({ page: opportunity ? 'Saved' : 'Today', opportunity })
      .catch(() => setError('Could not open the workspace.'));
  };
  return <main className="quick-capture">
    <header><span className="brand-lockup"><Radar size={17} aria-hidden="true" /> InternRadar</span>
      <IconButton label="Open workspace" onClick={() => workspace()}><ArrowUpRight size={16} /></IconButton>
    </header>
    <section className="quick-source">
      <p className="eyebrow">Current website</p><h1>{source.label}</h1>
      {'hint' in source && <p>{source.hint}</p>}
      <Button primary disabled={!tab} onClick={() => assistant(source.pick)}>{source.action}</Button>
    </section>
    {error && <p role="alert">{error}</p>}
    {profile && ['new', 'in_progress'].includes(profile.profile.career.onboarding_status) &&
      <button className="text-button" onClick={() => void openWorkspace({ page: 'My profile', setup: true })
        .catch(() => setError('Could not open setup.'))}>Complete setup</button>}
    <div className="section-heading"><h2>Recent captures</h2>
      <button className="text-button" onClick={() => void openWorkspace({ page: 'Saved' }).catch(() => setError('Could not open Saved.'))}>View all</button>
    </div>
    {items.length ? <CaptureRows items={items} recent onOpen={workspace} /> : <p className="muted">No captures yet.</p>}
    <footer className="quick-footer">
      <Button disabled={!tab} onClick={() => assistant()}><PanelRight size={15} />Expand assistant</Button>
      <Button onClick={() => workspace()}><ArrowUpRight size={15} />Open full workspace</Button>
    </footer>
  </main>;
}
