// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CareerSetup } from '../../entrypoints/sidepanel/CareerSetup';
import { syntheticPdf } from '../test/syntheticPdf';
import { getResume } from '../storage/resume';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('browser', {
    storage: { local: { set: vi.fn(async () => undefined) }, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function select(container: HTMLElement, file: File) {
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function click(container: HTMLElement, name: string) {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === name);
  expect(button).toBeDefined();
  button!.click();
}

async function expectText(container: HTMLElement, message: string) {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(container.textContent).toContain(message);
  });
}

it('opens the picker, retries the same file after rollback and reloads My Profile with the backend offline', async () => {
  const fetcher = vi.fn(async () => { throw new Error('Offline'); });
  vi.stubGlobal('fetch', fetcher);
  const container = document.createElement('div');
  document.body.append(container);
  let root = createRoot(container);
  try {
    await act(async () => { root.render(<CareerSetup setup={false} exit={() => undefined} />); });
    const picker = vi.spyOn(container.querySelector<HTMLInputElement>('input[type=file]')!, 'click');
    await act(async () => { click(container, 'Upload resume'); });
    expect(picker).toHaveBeenCalledOnce();
    const file = syntheticPdf('');
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    await act(async () => { select(container, file); });
    await expectText(container, 'Chrome could not complete');
    expect(await getResume()).toBeUndefined();
    await act(async () => { select(container, file); });
    await expectText(container, 'Resume saved locally.');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await act(async () => { root.render(<CareerSetup setup={false} exit={() => undefined} />); });
    await expectText(container, 'sample.pdf');
    expect(await getResume()).toBeDefined();

    const create = vi.fn(() => 'blob:local-resume');
    vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = vi.fn(); });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('sample.pdf');
      expect(this.href).toBe('blob:local-resume');
    });
    await act(async () => { click(container, 'Download'); });
    expect(create).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledOnce();

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => { click(container, 'Delete PDF'); });
    await expectText(container, 'Resume deleted from this Chrome profile.');
    expect(await getResume()).toBeUndefined();
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

it.each([true, false])('completes onboarding with a PDF selected: %s', async upload => {
  const career = {
    onboarding_status: 'in_progress', current_step: 4, experience: [], skills: [], interests: [], cities: [],
    countries: [], opportunity_types: [], work_modes: [],
  };
  const profile = { career, roles: [], projects: [], languages: [], frameworks: [], domains: [], industries: [],
    stages: [], locations: [], learning: [], exclusions: [], research_excerpt: '' };
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
    Response.json({ profile: init?.body ? JSON.parse(String(init.body)).profile : profile, existing: false, revision: 'synthetic' }));
  vi.stubGlobal('fetch', fetcher);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const exit = vi.fn();
  try {
    await act(async () => { root.render(<CareerSetup setup exit={exit} />); });
    await expectText(container, 'Resume and review');
    if (upload) {
      await act(async () => { select(container, syntheticPdf()); });
      await expectText(container, 'Resume saved locally.');
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { click(container, 'Finish setup and open workspace'); });
    expect(exit).toHaveBeenCalledOnce();
    const sent = JSON.parse(String(fetcher.mock.lastCall?.[1]?.body));
    expect(sent.profile.career.onboarding_status).toBe('completed');
    expect(JSON.stringify(sent)).not.toContain('sample.pdf');
    expect(Boolean(await getResume())).toBe(upload);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
