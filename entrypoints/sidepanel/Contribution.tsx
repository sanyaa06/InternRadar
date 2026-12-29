import { useState } from 'react';
import { radarApi } from '@/src/intelligence/companyRadar';
import { publicUrl } from '@/src/intelligence/quality';

interface ContributionReport {
  facts: { id: string; url: string; quote: string }[];
  suggestions: { section: string; text: string; refs: string[] }[];
  skills: string[]; projects: string[]; contacts: string[]; outreach: string; cached: boolean;
}

export function EvidenceLink({ url, children }: { url?: string; children: string }) {
  const href = url && publicUrl(url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : null;
}

export function Contribution({ companyId, onResearch }: { companyId: string; onResearch?: () => void }) {
  const [report, setReport] = useState<ContributionReport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <div className="contribution">
    <button type="button" className="secondary-button" disabled={busy} onClick={() => {
      setBusy(true); setError('');
      void radarApi<ContributionReport>(`/companies/${companyId}/contribution`, 'POST')
        .then(setReport).catch(() => setError('Could not prepare contribution suggestions.')).finally(() => setBusy(false));
    }}>How can I contribute?</button>
    {busy && <p role="status">Reviewing stored evidence…</p>}
    {error && <p role="alert">{error}</p>}
    {report && <div>
      <h4>Sourced company facts</h4>
      {report.facts.length ? report.facts.map(fact => <p key={fact.id}>{fact.quote} <EvidenceLink url={fact.url}>{fact.id}</EvidenceLink></p>)
        : <p>There is insufficient product evidence for a specific suggestion.</p>}
      <h4>Possible contributions</h4>
      {report.suggestions.map(item => <p key={item.section}>{item.text} · Evidence {item.refs.join(', ')}</p>)}
      {report.skills.length > 0 && <p>Relevant skills you entered · {report.skills.join(', ')}</p>}
      {report.projects.length > 0 && <p>Projects you could mention · {report.projects.join(', ')}</p>}
      <p>{report.outreach}</p><p>Contact categories · {report.contacts.join(', ')}</p>
      {report.cached && <p className="muted">Reused a saved contribution report.</p>}
      {onResearch && <button className="secondary-button" onClick={onResearch}>Open optional AI research</button>}
    </div>}
  </div>;
}

