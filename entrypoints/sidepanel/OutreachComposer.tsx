import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { PanelDialog } from './PanelDialog';
import { FixedActionFooter } from '@/src/ui/Primitives';
import { openWorkspace } from '@/src/ui/navigation';
import { useCareerProfile } from '@/src/storage/careerProfile';
import { createDraft, gmailCompose, outreachApi, outreachDrafts, PURPOSES, recipients, templateDraft,
  type ComposeContext, type OutreachDraft } from '@/src/storage/outreach';

const OpenComposer = createContext<(context?: ComposeContext, drafts?: boolean, draftId?: string) => void>(() => undefined);
export const useComposer = () => useContext(OpenComposer);

export function OutreachProvider({children}: {children: ReactNode}) {
  const [open, setOpen] = useState<{context: ComposeContext; drafts: boolean; draftId?: string}>();
  return <OpenComposer.Provider value={(context = {}, drafts = false, draftId) => setOpen({context, drafts, draftId})}>
    {children}
    {open && <Composer key={open.draftId ?? 'compose'} context={open.context} startWithDrafts={open.drafts} draftId={open.draftId} onClose={() => setOpen(undefined)} />}
  </OpenComposer.Provider>;
}

export function ComposeEmailButton({context, label = 'Compose email'}: {context: ComposeContext; label?: string}) {
  const open = useComposer();
  return <button type="button" className="secondary-button" onClick={() => open(context)}>{label}</button>;
}

function Composer({context, startWithDrafts, draftId, onClose}: {context: ComposeContext; startWithDrafts: boolean; draftId?: string; onClose: () => void}) {
  const [draft, setDraft] = useState(() => createDraft(context));
  const career = useCareerProfile(draft.mode === 'template')?.profile;
  const [saved, setSaved] = useState<OutreachDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [showDrafts, setShowDrafts] = useState(startWithDrafts);
  const [profile, setProfile] = useState<{profile: {research_excerpt: string}; excerpt_hash: string}>();
  const [share, setShare] = useState(false);
  const [emailPreview, setEmailPreview] = useState('');
  const [emailConsent, setEmailConsent] = useState(false);
  const [availability, setAvailability] = useState('');
  const [provider, setProvider] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [generated, setGenerated] = useState(false);
  const [syncPending, setSyncPending] = useState<OutreachDraft>();
  const patch = (changes: Partial<OutreachDraft>) => {
    setDraft(previous => ({...previous, ...changes}));
    setDirty(true);
  };
  async function action(work: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await work(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'The draft operation failed.'); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    let current = true;
    const refresh = (restore = false) => void outreachDrafts.list().then(items => {
      if (!current) return;
      setSaved(items);
      if (restore && draftId) {
        const draft = items.find(item => item.id === draftId);
        if (draft) setDraft(draft);
        else setError('This saved draft is no longer available.');
      }
    })
      .catch(() => { if (current) setError('Saved drafts could not be loaded.'); });
    const update = (changes: Record<string, unknown>) => { if (changes.internradar_outreach_drafts) refresh(); };
    browser.storage.onChanged.addListener(update);
    refresh(true);
    return () => { current = false; browser.storage.onChanged.removeListener(update); };
  }, [draftId]);
  useEffect(() => {
    setShare(false); setEmailConsent(false); setEmailPreview('');
    if (draft.mode !== 'ai') return;
    const abort = new AbortController();
    void fetch('http://127.0.0.1:8000/api/v1/profile', {signal: abort.signal})
      .then(response => { if (!response.ok) throw new Error(); return response.json(); })
      .then(value => setProfile(value)).catch(() => undefined);
    if (draft.replyId) void outreachApi<{ excerpt: string }>(`/messages/${draft.replyId}/excerpt`)
      .then(value => { if (!abort.signal.aborted) setEmailPreview(value.excerpt); }).catch(() => undefined);
    return () => abort.abort();
  }, [draft.mode, draft.replyId, draft.id]);

  async function save(value = draft) {
    const saved = await outreachDrafts.save(value);
    setDraft(saved); setSaved(await outreachDrafts.list()); setDirty(false);
    return saved;
  }
  const allowReplace = () => !(draft.subject || draft.body) || window.confirm('Replace the current subject and body?');
  function close() { if (!dirty || window.confirm('Close without saving these edits?')) onClose(); }

  async function registerSession(value: OutreachDraft) {
    await outreachApi('/sessions', 'POST', {
      id: crypto.randomUUID(), draft_id: value.id, company: value.company, company_id: value.companyId, role: value.role,
      contact: value.contact, recipients: recipients(value.to), subject: value.subject, created_at: value.createdAt,
      application_id: value.applicationId, opportunity_id: value.opportunityId, account: value.account,
      advertised: value.advertised && value.purpose === 'Advertised internship',
    });
  }

  return <PanelDialog titleId="outreach-composer-title" onDismiss={close}>
    <section className="modal outreach-composer">
      <div className="dialog-heading">
        <h2 id="outreach-composer-title">{draft.company ? `Compose email · ${draft.company}` : 'Compose email'}</h2>
        <button className="icon-button" type="button" aria-label="Close composer" onClick={close}>×</button>
      </div>
      {window.location.pathname !== '/workspace.html' && <button type="button" className="text-button" disabled={busy}
        onClick={() => void action(async () => {
          const saved = await save();
          await openWorkspace({ page: 'Inbox', composer: true, draft: saved.id });
          onClose();
        })}>Continue in workspace</button>}
      <details open={showDrafts} onToggle={event => setShowDrafts(event.currentTarget.open)}><summary>Saved drafts ({saved.length})</summary>
        {saved.map(item => <div className="tracker-actions" key={item.id}>
          <span>{item.subject || item.company || 'Untitled draft'} · {new Date(item.updatedAt).toLocaleDateString()}</span>
          <button className="secondary-button" onClick={() => {
            if (!dirty || window.confirm('Open this draft and discard unsaved edits?')) {
              setDraft(item); setDirty(false); setGenerated(false); setNotice('');
            }
          }}>Open draft</button>
          <button className="secondary-button" disabled={busy} onClick={() => {
            if (window.confirm('Delete this local draft?')) void action(async () => {
              await outreachDrafts.remove(item.id); setSaved(await outreachDrafts.list());
              if (draft.id === item.id) {setDraft(createDraft(context)); setDirty(false);}
            });
          }}>Delete</button>
        </div>)}
      </details>
      {draft.contact && <p className="muted">Contact · {draft.contact}{draft.contactRole ? ` · ${draft.contactRole}` : ''}</p>}
      <label>Composition mode<select value={draft.mode} onChange={event => patch({mode: event.target.value as OutreachDraft['mode']})}>
        <option value="manual">Write my own</option><option value="template">Use a reusable template</option>
        <option value="ai">AI-personalized email</option>
      </select></label>
      <label>Purpose<select value={draft.purpose} onChange={event => patch({purpose: event.target.value as OutreachDraft['purpose']})}>
        {PURPOSES.map(value => <option key={value} disabled={value === 'Follow-up introduction after applying' && !draft.applicationConfirmed}>{value}</option>)}
      </select></label>
      {draft.recipients && draft.recipients.length > 1 && <label>Suggested recipient<select value={draft.recipients.includes(draft.to) ? draft.to : ''}
        onChange={event => patch({to: event.target.value})}>
        <option value="">Enter manually</option>{draft.recipients.map(email => <option key={email}>{email}</option>)}
      </select></label>}
      <label>To<input value={draft.to} onChange={event => patch({to: event.target.value})} placeholder="name@company.com" /></label>
      <label>CC (optional)<input value={draft.cc} onChange={event => patch({cc: event.target.value})} /></label>
      {draft.mode === 'template' && <div className="tracker-actions">
        <button className="secondary-button" onClick={() => { if (allowReplace()) patch(templateDraft(draft, career)); }}>Fill template · 0 AI requests</button>
      </div>}
      {!!draft.linkedinPostText && <details open><summary>LinkedIn signal context</summary>
        <p><strong>{draft.linkedinSignalCategory || 'General company mention'}</strong>{draft.linkedinAuthor ? ` · ${draft.linkedinAuthor}` : ''}{draft.linkedinPublishedAt ? ` · ${draft.linkedinPublishedAt}` : ''}</p>
        {draft.linkedinPostUrl && <p>{draft.linkedinPostUrl}</p>}
        <blockquote>{draft.linkedinPostText.slice(0, 500)}</blockquote>
        {!!draft.linkedinEvidence?.length && <p>Supporting evidence · {draft.linkedinEvidence.join(' · ')}</p>}
        <p>Original post text is treated as untrusted source context. It will only be used when you generate an AI draft.</p>
      </details>}
      {draft.mode === 'ai' && <details><summary>AI generation and consent</summary>
        {draft.applicationPlatform && <p>{draft.applicationPlatform} · {draft.applicationConfirmed ? 'Application confirmed in Tracker' : 'Application unconfirmed'}</p>}
        {draft.vacancyEvidence && <details><summary>Vacancy evidence included on generation</summary><blockquote>{draft.vacancyEvidence}</blockquote></details>}
        <label>Provider<select value={provider} onChange={event => setProvider(event.target.value)}><option value="auto">Automatic · free-only</option><option value="groq">Groq</option><option value="gemini">Gemini</option></select></label>
        <label>Availability to include<input value={availability} onChange={event => setAvailability(event.target.value)} placeholder="Optional. Sent only when you generate." /></label>
        {!!profile?.profile.research_excerpt && <><blockquote>{profile.profile.research_excerpt}</blockquote>
          <label><input type="checkbox" checked={share} onChange={event => setShare(event.target.checked)} /> Share exactly this profile excerpt</label></>}
        {!!emailPreview && <><blockquote>{emailPreview}</blockquote><label><input type="checkbox" checked={emailConsent}
          onChange={event => setEmailConsent(event.target.checked)} /> Share exactly this email excerpt for the draft</label></>}
        <div className="tracker-actions">
          <button className="secondary-button" disabled={busy} onClick={() => {
            if (allowReplace()) void action(async () => {
              const value = await outreachApi<{subject: string; body: string; cache_hit: boolean}>('/draft', 'POST', {
                company: draft.company, company_id: draft.companyId, role: draft.role, contact: draft.contact,
                contact_role: draft.contactRole, advertised: draft.advertised ?? false,
                email_purpose: draft.purpose === 'Follow-up introduction after applying' && !draft.applicationConfirmed ? 'Speculative outreach' : draft.purpose,
                application_confirmed: draft.applicationConfirmed ?? false, application_platform: draft.applicationPlatform ?? '',
                vacancy_evidence: draft.vacancyEvidence?.slice(0, 1500) ?? '',
                availability, provider, share_profile: share, profile_hash: share ? profile?.excerpt_hash : undefined,
                linkedin_post_text: draft.linkedinPostText ?? '', linkedin_post_url: draft.linkedinPostUrl ?? '',
                linkedin_author: draft.linkedinAuthor ?? '', linkedin_published_at: draft.linkedinPublishedAt ?? '',
                linkedin_signal_category: draft.linkedinSignalCategory ?? '', linkedin_evidence: draft.linkedinEvidence ?? [],
                approved_email_id: emailConsent ? draft.replyId : undefined,
                approved_email_excerpt: emailConsent ? emailPreview : undefined, regenerate: generated,
              });
              patch({subject: value.subject, body: value.body}); setGenerated(true);
              setNotice(value.cache_hit ? 'Cached draft loaded.' : 'Draft generated. Review before sending.');
            });
          }}>{generated ? 'Regenerate draft' : 'Generate draft'} · up to 1 request</button>
        </div>
      </details>}
      <label>Subject<input maxLength={200} value={draft.subject} onChange={event => patch({subject: event.target.value})} /></label>
      <label>Message<textarea rows={9} value={draft.body} onChange={event => patch({body: event.target.value})} /></label>
      {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
      {syncPending && <div className="tracker-actions"><button className="secondary-button" disabled={busy}
        onClick={() => void action(async () => { await registerSession(syncPending); setSyncPending(undefined); })}>Retry saving the Gmail matching session</button></div>}
      <FixedActionFooter>
        <button className="secondary-button" disabled={busy} onClick={() => void action(async () => { await save(); setNotice('Draft saved locally.'); })}>Save draft</button>
        <button className="secondary-button" disabled={busy} onClick={() => void action(async () => {
          await navigator.clipboard.writeText(`Subject: ${draft.subject}\n\n${draft.body}`); setNotice('Draft copied.');
        })}>Copy draft</button>
        <button className="primary-button" disabled={busy} onClick={() => void action(async () => {
          const compose = gmailCompose(draft);
          if (compose.clipboard) await navigator.clipboard.writeText(draft.body);
          const opened = {...draft, openedAt: new Date().toISOString()};
          await browser.tabs.create({url: compose.url});
          setSyncPending(opened);
          await save(opened);
          try { await registerSession(opened); setSyncPending(undefined); }
          catch { setError('Gmail opened. The matching session could not be saved to the backend.'); }
          setNotice(compose.clipboard ? 'Message copied. Paste it into Gmail, then review and send manually.' : 'Gmail opened. Review and send manually.');
        })}>Open in Gmail</button>
      </FixedActionFooter>
    </section>
  </PanelDialog>;
}
