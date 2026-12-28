import { useEffect, useMemo, useState } from 'react';
import type { Application, ApplicationDraft } from '@/src/types/application';
import { APPLICATION_STATUSES } from '@/src/types/application';
import { applications } from '@/src/storage/applications';
import { gmailContext, gmailMessages, gmailReview, gmailSettings, gmailStatus, gmailSync, outreachApi, type GmailMessage, type GmailStatus } from '@/src/storage/outreach';
import { useComposer } from './OutreachComposer';

export function GmailInbox({ records, settingsOnly = false }: { records: Application[]; settingsOnly?: boolean }) {
  const openComposer = useComposer();
  const [status, setStatus] = useState<GmailStatus>();
  const [messages, setMessages] = useState<GmailMessage[]>([]);
  const [view, setView] = useState('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = async () => {
    setError('');
    try {
      const [nextStatus, nextMessages] = await Promise.all([
        gmailStatus(),
        settingsOnly ? Promise.resolve({ items: [] }) : gmailMessages(view),
      ]);
      setStatus(nextStatus);
      setMessages(nextMessages.items);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Gmail could not be loaded.');
    }
  };

  useEffect(() => { void refresh(); }, [view]);
  useEffect(() => {
    if (settingsOnly) return;
    const context = records.map(record => ({
      id: record.id,
      company: record.company,
      role: record.role,
      reference: record.jobReferenceId ?? '',
      category: record.category,
      opportunity_id: record.opportunityId,
      emails: [...record.emails, ...record.contacts.flatMap(contact => contact.email ? [contact.email] : [])],
      threads: [...record.gmailThreadIds ?? [], ...record.gmailMessageIds ?? []],
    }));
    void gmailContext(context).catch(() => undefined);
  }, [records, settingsOnly]);

  const linked = useMemo(() => new Map(records.map(record => [record.id, record])), [records]);

  async function action(work: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await work(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The Gmail operation failed.');
    } finally { setBusy(false); }
  }

  async function connect() {
    await action(async () => {
      const value = await outreachApi<{ url: string }>('/connect', 'POST');
      await browser.tabs.create({ url: value.url });
      setNotice('Complete Google authorization in the opened tab.');
    });
  }

  async function disconnect() {
    if (!window.confirm('Disconnect Gmail and revoke the local authorization?')) return;
    await action(async () => {
      await outreachApi('/disconnect', 'POST');
      setStatus(previous => previous ? { ...previous, connected: false, periodic: false, account: null } : previous);
      setMessages([]);
      setNotice('Gmail disconnected.');
    });
  }

  async function sync() {
    await action(async () => {
      const result = await gmailSync();
      await refresh();
      setNotice(result?.errors?.length
        ? `Sync completed with ${result.errors.length} warning${result.errors.length === 1 ? '' : 's'}.`
        : `Sync completed. ${result?.inserted ?? 0} relevant message${result?.inserted === 1 ? '' : 's'} cached.`);
    });
  }

  async function reviewMessage(message: GmailMessage, actionName: 'link' | 'unlink' | 'confirm' | 'dismiss', applicationId?: string) {
    await action(async () => {
      const updated = await gmailReview(message.id, actionName, applicationId);
      setMessages(previous => previous.map(item => item.id === message.id ? updated : item));
      if (actionName === 'confirm' && updated.application_id) {
        const record = linked.get(updated.application_id);
        if (record) {
          const patch: Partial<ApplicationDraft> = {};
          if (message.suggested_status && APPLICATION_STATUSES.includes(message.suggested_status as Application['status'])) {
            patch.status = message.suggested_status as Application['status'];
          }
          if (message.direction === 'sent') {
            patch.gmailMessageIds = [...record.gmailMessageIds ?? [], message.id];
            patch.gmailThreadIds = [...record.gmailThreadIds ?? [], message.thread_id];
          }
          if (message.followup) patch.followUpDate = message.followup.slice(0, 10);
          await applications.update(record.id, patch, record.revision);
        }
      }
      setNotice(actionName === 'dismiss' ? 'Correspondence dismissed.' : 'Correspondence review saved.');
    });
  }

  return <section className="gmail-inbox">
    {!settingsOnly && <div className="section-heading"><h2>Gmail</h2>{status?.connected && <button className="secondary-button" disabled={busy} onClick={() => void sync()}>Sync Gmail</button>}</div>}
    {!status ? <p className="empty-state">Checking Gmail connection…</p> : !status.connected ? <div className="empty-state">
      <h3>Read-only Gmail inbox</h3>
      <p>Connect a Gmail account to detect sent outreach and recruitment replies. InternRadar never sends or deletes email.</p>
      {status.auth_error && <p role="alert">{status.auth_error}</p>}
      {!status.configured ? <p role="alert">Gmail OAuth is not configured on the local backend.</p>
        : <button className="primary-button" disabled={busy} onClick={() => void connect()}>Connect Gmail</button>}
    </div> : <>
      <p>{status.account} · {status.last_sync ? `Last sync ${new Date(status.last_sync).toLocaleString()}` : 'Not synchronized yet'}</p>
      {status.last_result?.errors?.length ? <p role="alert">{status.last_result.errors.join(' ')}</p> : null}
      <div className="tracker-filters">
        {!settingsOnly && <label>View<select value={view} onChange={event => setView(event.target.value)}>
          {['all', 'sent', 'replies', 'unmatched', 'action', 'interviews', 'assessments', 'rejections'].map(value => <option key={value} value={value}>{(value[0]?.toUpperCase() ?? '') + value.slice(1)}</option>)}
        </select></label>}
        <label><input type="checkbox" checked={status.periodic} onChange={event => void action(async () => {
          const next = await gmailSettings(event.target.checked, status.interval, status.followup_days);
          setStatus(previous => previous ? { ...previous, periodic: Boolean(next && typeof next === 'object' && 'periodic' in next ? (next as { periodic: boolean }).periodic : event.target.checked) } : previous);
        })} /> Periodic sync</label>
      </div>
      <div className="tracker-actions"><button className="secondary-button" disabled={busy} onClick={() => void disconnect()}>Disconnect</button></div>
    </>}
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {!settingsOnly && status?.connected && !messages.length && <p className="empty-state">No relevant correspondence in this view.</p>}
    {messages.map(message => <article className="opportunity-card" key={message.id}>
      <div className="card-meta"><span>{message.direction === 'sent' ? 'Sent outreach' : message.classification}</span><time>{new Date(message.date).toLocaleString()}</time></div>
      <h3>{message.subject || 'No subject'}</h3>
      {message.company && <p>{message.company}{message.role ? ` · ${message.role}` : ''}</p>}
      <p>{message.preview}</p>
      {message.suggested_status && <p>Suggested status: <strong>{message.suggested_status}</strong></p>}
      {message.match_reasons?.length > 0 && <p>{message.match_reasons.join(' · ')}</p>}
      {message.application_id && linked.get(message.application_id) && <p>Tracker: {linked.get(message.application_id)?.company || linked.get(message.application_id)?.role}</p>}
      {message.confidence === 'ambiguous' && <p>Multiple applications could match. Select a link below.</p>}
      <div className="tracker-actions">
        {records.map(record => !message.application_id || record.id === message.application_id
          ? <button className="secondary-button" key={record.id} disabled={busy} onClick={() => void reviewMessage(message, 'link', record.id)}>Link · {record.company || record.role}</button>
          : null)}
        {message.application_id && <button className="primary-button" disabled={busy} onClick={() => void reviewMessage(message, 'confirm', message.application_id!)}>Confirm status suggestion</button>}
        <button className="secondary-button" disabled={busy} onClick={() => void reviewMessage(message, 'unlink')}>Unlink</button>
        <button className="secondary-button" disabled={busy} onClick={() => void reviewMessage(message, 'dismiss')}>Dismiss</button>
        {message.direction === 'received' && <button className="secondary-button" onClick={() => openComposer({
          company: message.company, role: message.role, applicationId: message.application_id ?? undefined,
          advertised: Boolean(message.application_id && linked.get(message.application_id)?.category === 'Internship'),
          recipients: message.from, purpose: 'Recruiter reply', replyId: message.id,
        })}>Reply</button>}
      </div>
    </article>)}
  </section>;
}
