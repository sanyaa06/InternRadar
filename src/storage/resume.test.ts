// @vitest-environment node
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteResume, getResume, observeResume, RESUME_LIMIT, saveResume, validateResume, viewResume } from './resume';
import { syntheticPdf } from '../test/syntheticPdf';

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('local PDF storage', () => {
  it.each(['application/pdf', '', 'application/octet-stream'])('accepts a valid PDF with MIME type %j', async type => {
    const file = syntheticPdf(type);
    const saved = await saveResume(file);
    expect(saved.filename).toBe(file.name);
    expect(saved.size).toBe(file.size);
    expect(saved.pdf.type).toBe('application/pdf');
    const reopened = await getResume();
    expect(reopened?.version).toBe(saved.version);
    expect(await reopened?.pdf.text()).toBe(await file.text());
  });

  it('rejects incorrect names, mislabeled bytes, inappropriate MIME types and oversize files', async () => {
    await expect(validateResume(syntheticPdf('application/pdf', 'example.txt'))).rejects.toThrow('Choose a PDF');
    await expect(validateResume(new File(['plain text'], 'example.pdf'))).rejects.toThrow('PDF header');
    await expect(validateResume(syntheticPdf('text/html'))).rejects.toThrow('Choose a PDF');
    await expect(validateResume(new File([new Uint8Array(RESUME_LIMIT + 1)], 'large.pdf'))).rejects.toThrow('10 MB');
    expect(await getResume()).toBeUndefined();
  });

  it('retains the original PDF and metadata when the replacement transaction aborts', async () => {
    const original = await saveResume(syntheticPdf());
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    await expect(saveResume(syntheticPdf('', 'replacement.pdf'))).rejects.toThrow('could not complete');
    expect((await getResume())?.version).toBe(original.version);
    expect((await getResume())?.filename).toBe(original.filename);
    expect((await saveResume(syntheticPdf('', 'replacement.pdf'))).version).not.toBe(original.version);
    await deleteResume();
    expect(await getResume()).toBeUndefined();
  });

  it('updates other interfaces after commit without sharing PDF data in notifications', async () => {
    type Listener = (changes: Record<string, unknown>, area: string) => void;
    const listeners = new Set<Listener>();
    const notify = vi.fn(async (changes: Record<string, unknown>) => {
      for (const listener of listeners) listener(changes, 'local');
    });
    vi.stubGlobal('browser', { storage: { local: { set: notify }, onChanged: {
      addListener: (listener: Listener) => listeners.add(listener),
      removeListener: (listener: Listener) => listeners.delete(listener),
    } } });
    const read = vi.fn();
    const stop = observeResume(read);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith(undefined));
      const saved = await saveResume(syntheticPdf());
      await vi.waitFor(() => expect(read.mock.lastCall?.[0]?.version).toBe(saved.version));
      expect(notify).toHaveBeenLastCalledWith({ internradar_resume_change: expect.any(String) });
      await deleteResume();
      await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith(undefined));
    } finally { stop(); }
  });

  it('opens a separate local viewer for the selected version', async () => {
    const create = vi.fn(async (_options: { url: string }) => undefined);
    vi.stubGlobal('browser', { runtime: { getURL: (path: string) => `chrome-extension://fake${path}` }, tabs: { create } });
    const saved = await saveResume(syntheticPdf());
    await viewResume(saved);
    const url = new URL(create.mock.lastCall![0].url);
    expect(url.pathname).toBe('/resume.html');
    expect(url.searchParams.get('version')).toBe(saved.version);
  });
});
