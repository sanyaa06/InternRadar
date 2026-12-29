export const RESUME_LIMIT = 10 * 1024 * 1024;
const RESUME_CHANGE = 'internradar_resume_change';

export interface ResumeRecord { filename: string; size: number; uploadedAt: string; version: string; pdf: Blob }

export async function validateResume(file: File, limit = RESUME_LIMIT) {
  const mime = file.type.toLowerCase();
  if (!/\.pdf$/i.test(file.name) || !['', 'application/pdf', 'application/x-pdf', 'application/octet-stream'].includes(mime)) {
    throw new Error('Choose a PDF file.');
  }
  if (file.size > limit) throw new Error(`The PDF must be ${Math.floor(limit / (1024 * 1024))} MB or smaller.`);
  const signature = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
  if (signature !== '%PDF-') throw new Error('This file does not have a valid PDF header.');
}

async function resumeTransaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  if (typeof indexedDB === 'undefined') throw new Error('Local resume storage is unavailable in this window.');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('internradar-resume', 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
    request.onerror = () => reject(new Error('Could not open local resume storage. Reopen InternRadar and retry.'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Local resume storage is blocked. Close other InternRadar windows and retry.'));
    };
  });

  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('files', mode);
      const request = work(transaction.objectStore('files'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => {
        const failure = transaction.error ?? request.error;
        reject(new Error(failure?.name === 'QuotaExceededError'
          ? 'Chrome does not have enough local storage for this PDF.'
          : 'Chrome could not complete the local resume operation. Try again.'));
      };
    });
  } finally {
    db.close();
  }
}

export const getResume = () => resumeTransaction<ResumeRecord | undefined>('readonly', store => store.get('current'));

export function observeResume(onRead: (value: ResumeRecord | undefined) => void, onError?: (error: Error) => void) {
  let active = true;
  let revision = 0;
  const read = () => {
    const request = ++revision;
    void getResume().then(value => {
      if (active && request === revision) onRead(value);
    }, error => {
      if (active && request === revision) onError?.(error);
    });
  };
  const changed = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && changes[RESUME_CHANGE]) read();
  };
  const events = typeof browser === 'undefined' ? undefined : browser.storage?.onChanged;
  events?.addListener(changed);
  read();
  return () => { active = false; events?.removeListener(changed); };
}

async function notify() {
  try {
    if (typeof browser !== 'undefined') await browser.storage?.local?.set({ [RESUME_CHANGE]: crypto.randomUUID() });
  } catch {
    // The PDF transaction already committed. A notification cannot roll it back.
  }
}

export async function saveResume(file: File, onSaving?: () => void) {
  await validateResume(file);
  const pdf = new Blob([await file.arrayBuffer()], { type: 'application/pdf' });
  const uploadedAt = new Date().toISOString();
  const record: ResumeRecord = {
    filename: file.name, size: pdf.size, uploadedAt,
    version: `PDF ${uploadedAt.slice(0, 10)} · ${crypto.randomUUID().slice(0, 8)}`, pdf,
  };
  onSaving?.();
  await resumeTransaction('readwrite', store => store.put(record, 'current'));
  void notify();
  return record;
}

export async function deleteResume() {
  await resumeTransaction('readwrite', store => store.delete('current'));
  void notify();
}

export function downloadResume(resume: ResumeRecord) {
  const url = URL.createObjectURL(resume.pdf);
  const link = document.createElement('a');
  link.href = url;
  link.download = resume.filename;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

export function viewResume(resume: ResumeRecord) {
  const url = browser.runtime.getURL('/resume.html');
  return browser.tabs.create({ url: `${url}?${new URLSearchParams({ version: resume.version })}` });
}
