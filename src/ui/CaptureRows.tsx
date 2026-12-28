import { ChevronRight } from 'lucide-react';
import type { Opportunity } from '../types/opportunity';

export function CaptureRows({ items, recent, onOpen }: {
  items: Opportunity[]; recent?: boolean; onOpen: (id: string) => void;
}) {
  return <ul className="compact-list">{(recent ? items.slice(0, 3) : items).map(item => <li key={item.id}>
    <button className="compact-row" onClick={() => onOpen(item.id)}>
      <span className="row-summary">
        <strong>{item.companyName || String(item.structured.hiringCompanyName?.value || '') ||
          item.sourceRole || item.structured.roleTitles[0]?.title || 'Saved capture'}</strong>
        <span>{[item.sourceRole || item.structured.roleTitles[0]?.title || item.signalCategory || item.category,
          item.source ?? (item.originalUrl?.includes('linkedin.com') ? 'LinkedIn' : 'Manual capture'),
          !recent && item.employmentType && item.employmentType !== 'Unknown' ? item.employmentType : undefined,
          !recent ? new Date(item.capturedAt).toLocaleDateString() : undefined,
          !recent && item.aiEnrichmentStatus !== 'not-analyzed' ? item.aiEnrichmentStatus : undefined].filter(Boolean).join(' · ')}</span>
      </span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>
  </li>)}</ul>;
}
