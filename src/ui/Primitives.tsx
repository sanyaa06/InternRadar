import { useId, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react';

export function Button({ primary, className = '', type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type={type} className={`${primary ? 'primary-button' : 'secondary-button'} ${className}`} {...props} />;
}

export function IconButton({ label, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" aria-label={label} title={label} className="icon-button" {...props} />;
}

export function EmptyState({ children }: { children: ReactNode }) { return <div className="empty-state">{children}</div>; }
export function SectionHeader({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="section-heading"><h2>{title}</h2>{children}</div>;
}
export function CollapsibleSection({ title, children, lazy = false }: { title: string; children: ReactNode; lazy?: boolean }) {
  const [opened, setOpened] = useState(false);
  return <details className="disclosure" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>{title}</summary>{(!lazy || opened) && children}
  </details>;
}
export function Input({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return <label>{label}<input {...props} /></label>;
}
export function Pagination({ page, total, size, onChange }: { page: number; total: number; size: number; onChange: (next: number) => void }) {
  if (total <= size && !page) return null;
  return <nav className="tracker-actions" aria-label="Result pages">
    <Button disabled={!page} onClick={() => onChange(page - 1)}>Previous page</Button>
    <span>Page {page + 1} of {Math.max(1, Math.ceil(total / size))}</span>
    <Button disabled={(page + 1) * size >= total} onClick={() => onChange(page + 1)}>Next page</Button>
  </nav>;
}
export function FixedActionFooter({ children }: { children: ReactNode }) {
  return <footer className="fixed-actions tracker-actions">{children}</footer>;
}
export function DataTable({ headers, children, label }: { headers: string[]; children: ReactNode; label: string }) {
  return <table className="data-table" aria-label={label}>
    <thead><tr>{headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead><tbody>{children}</tbody>
  </table>;
}

export function Tabs<T extends string>({ label, values, selected, onChange, children }: {
  label: string; values: readonly T[]; selected: T; onChange: (value: T) => void; children: ReactNode;
}) {
  const id = useId();
  return <>
    <div className="segmented-tabs" role="tablist" aria-label={label}>
      {values.map((value, index) => <button type="button" role="tab" key={value} id={`${id}-${value}`}
        aria-selected={selected === value} aria-controls={`${id}-panel`} tabIndex={selected === value ? 0 : -1}
        onClick={() => onChange(value)} onKeyDown={event => {
          const next = event.key === 'ArrowLeft' ? (index + values.length - 1) % values.length
            : event.key === 'ArrowRight' ? (index + 1) % values.length : event.key === 'Home' ? 0
            : event.key === 'End' ? values.length - 1 : undefined;
          if (next === undefined) return;
          event.preventDefault();
          onChange(values[next]!);
          event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
        }}>{value}</button>)}
    </div>
    <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${selected}`}>{children}</div>
  </>;
}
