import { extractStructuredOpportunity, isValidAdvertisedRoleTitle, preprocessText } from './extractOpportunity';
import { classifyLinkedInSignal, extractLinkedInCompanyCandidates } from './linkedinSignals';
import { formatStipend } from './quality';
import { isLinkedInTab } from '../utils/picker';
import { buildManualCaptureDraft, classifyEmployment, recognizeSource } from './sourceCapture';

export const SELECTION_MENU = 'internradar-selection-capture';
export const PENDING_SELECTION = 'internradar_pending_selection';

export function selectionPolicy(url: string) {
  try {
    const page = new URL(url);
    if (!['https:', 'http:'].includes(page.protocol) || page.username || page.password) return 'unsupported';
    const host = page.hostname.replace(/\.$/, '');
    const restricted = ['wellfound.com', 'ycombinator.com', 'workatastartup.com', 'linkedin.com', 'angel.co'];
    if (restricted.some(domain => host === domain || host.endsWith('.' + domain))) return 'restricted';
    return ['localhost', '127.0.0.1', '[::1]'].includes(host) ? 'local' : 'confirm';
  } catch { return 'unsupported'; }
}

export function pendingSelection(info: { pageUrl: string; frameUrl?: string; selectionText?: string }, tabId?: number) {
  const url = info.frameUrl ?? info.pageUrl;
  const parentPolicy = selectionPolicy(info.pageUrl);
  const policy = parentPolicy === 'restricted' ? parentPolicy : selectionPolicy(url);
  return {
    id: crypto.randomUUID(), url, tabId, capturedAt: new Date().toISOString(),
    source: isLinkedInTab({ id: 1, url }) ? 'LinkedIn' as const : recognizeSource(url).source, policy,
    text: policy === 'local' || policy === 'confirm' ? (info.selectionText ?? '').trim().slice(0, 12000) : '',
  };
}
export type PendingSelection = ReturnType<typeof pendingSelection>;

export function extractSelection(pending: PendingSelection) {
  const text = preprocessText(pending.text);
  const fields = extractStructuredOpportunity({ text, originalUrl: pending.url });
  const category = classifyLinkedInSignal(text);
  const label = (pattern: string) => text.match(new RegExp(`^(?:${pattern})\\s*:\\s*([^\\n]+)`, 'im'))?.[1]?.trim();
  const companyLabel = label('company|organization|startup');
  const candidates = extractLinkedInCompanyCandidates({ text, companyName: companyLabel })
    .filter(candidate => !/[.!?]\s|\b(?:because|during|which|that|because we)\b/i.test(candidate.name));
  const roleLabel = label('job title|position|role');
  const historical = /Historical|retrospective|Candidate seeking/i.test(category);
  const role = historical ? undefined : (roleLabel && isValidAdvertisedRoleTitle(roleLabel) ? roleLabel : fields.roleTitles[0]?.title);
  const employmentType = role ? classifyEmployment(label('employment type|job type') ?? role) : 'Unknown';
  const profile = Boolean(label('product(?: description)?|company description|industry|team size'));
  const company = candidates.length === 1 ? candidates[0]?.name : undefined;
  const website = label('company website|website');
  const size = label('team size|company size');
  const values = (items: typeof fields.requiredSkills) => items.map(item => String(item.value)).filter(value => !/^unknown$/i.test(value)).join(', ') || undefined;
  return {
    category: role && category === 'Internship announcement' && employmentType !== 'Internship'
      ? employmentType === 'Full-time / Internship' ? 'Mixed employment listing' : 'Job listing'
      : category,
    candidates, fields,
    draft: {
      ...buildManualCaptureDraft(pending.url),
      captureType: role ? 'Opportunity' as const : profile && !historical ? 'Company profile' as const : 'Company signal' as const,
      company, role, employmentType,
      location: label('location') ?? (fields.location ? String(fields.location.value) : undefined),
      workMode: label('work mode') ?? values([fields.workMode]),
      compensation: label('compensation|salary|stipend') ?? (fields.stipend ? formatStipend(fields.stipend) : undefined),
      requirements: label('experience(?: requirements)?|requirements|eligibility') ?? values(fields.eligibilityRequirements),
      technicalSkills: fields.skillGroups?.length ? fields.skillGroups.map(group => group.evidence).join('\n') : values(fields.requiredSkills),
      preferredSkills: values(fields.preferredSkills),
      applicationInstructions: label('application instructions|how to apply') ?? values(fields.applicationMethods),
      duration: label('duration') ?? (fields.duration ? String(fields.duration.value) : undefined),
      applicationEmail: values(fields.applicationEmails),
      companyWebsite: website && /^https?:\/\/\S+$/i.test(website) ? website : undefined,
      teamSize: size && /^\d{1,6}$/.test(size) ? Number(size) : undefined,
      industry: label('industry') ?? values(fields.industry),
      productDescription: label('product(?: description)?|company description'),
      ycBatch: label('yc batch'),
      evidence: fields.supportingEvidence.join('\n'),
    },
  };
}

export function registerSelectionMenu(api: Pick<typeof browser, 'contextMenus' | 'runtime' | 'storage' | 'sidePanel'>) {
  api.runtime.onInstalled.addListener(() => {
    // Updating in place also handles an unpacked extension reload.
    void api.contextMenus.update(SELECTION_MENU, { title: 'Capture with InternRadar', contexts: ['selection'] })
      .catch(() => { api.contextMenus.create({ id: SELECTION_MENU, title: 'Capture with InternRadar', contexts: ['selection'] }); });
  });
  api.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== SELECTION_MENU) return;
    const pending = pendingSelection({ ...info, pageUrl: info.pageUrl ?? tab?.url ?? '' }, tab?.id);
    if (tab?.windowId !== undefined) {
      // Chrome requires the open call to run within the original gesture.
      void api.sidePanel.open({ windowId: tab.windowId }).catch(() => undefined);
    }
    void api.storage.session.set({ [PENDING_SELECTION]: pending }).catch(console.error);
  });
}
