import { test as base, chromium, expect, type BrowserContext, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

type QA = {
  context: BrowserContext;
  origin: string;
  open: (page: 'popup' | 'sidepanel' | 'workspace', query?: string) => Promise<Page>;
  inspect: () => Promise<{ calls: { kind: string; query?: string; stage?: string; private_field?: boolean; profile_shared?: boolean }[]; companies: { id: string; name: string }[] }>;
  scenario: (name: string, attempts?: number) => Promise<void>;
  state: () => Promise<Record<string, unknown>>;
  restartBrowser: () => Promise<void>;
  restartBackend: () => Promise<void>;
};

export const test = base.extend<{ qa: QA }>({
  qa: async ({}, use, info) => {
    const folder = await mkdtemp(resolve(tmpdir(), 'internradar-playwright-'));
    await writeFile(resolve(folder, '.internradar-qa'), '');
    const spawnBackend = () => spawn(process.env.QA_PYTHON ?? resolve('backend/.venv/bin/python'), ['qa/backend.py', folder], {
      env: { PATH: process.env.PATH, TMPDIR: folder, HOME: folder, PYTHONPATH: resolve('backend'), LANG: 'en_US.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let backend: ReturnType<typeof spawnBackend> | undefined;
    let stderr = '';
    let context: BrowserContext | undefined;
    const problems: string[] = [];
    let proxy: ReturnType<typeof createServer> | undefined;
    let port = 0;
    const backendUrl = () => `http://127.0.0.1:${port}`;
    const startBackend = async () => {
      const child = spawnBackend();
      backend = child;
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      port = await new Promise<number>((done, fail) => {
        let output = '';
        const timer = setTimeout(() => fail(new Error('QA backend startup timed out')), 12_000);
        child.once('error', error => { clearTimeout(timer); fail(error); });
        child.once('exit', code => { clearTimeout(timer); fail(new Error(`QA backend exited with ${code}.\n${stderr}`)); });
        child.stdout.on('data', data => {
          output += String(data);
          const match = /QA_PORT=(\d+)/.exec(output);
          if (match) { clearTimeout(timer); done(Number(match[1])); }
        });
      });
      await expect.poll(async () => (await fetch(backendUrl() + '/health').catch(() => undefined))?.status).toBe(200);
    };
    const stopBackend = async (signal: NodeJS.Signals = 'SIGTERM') => {
      if (!backend?.pid || backend.exitCode !== null || backend.signalCode !== null) return;
      const child = backend;
      const exit = once(child, 'exit');
      child.kill(signal);
      const force = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exit;
      clearTimeout(force);
    };
    try {
      await startBackend();
      proxy = createServer((incoming, outgoing) => {
        // Rebase the production extension's fixed address onto this test's ephemeral backend.
        // No proxy request can reach the real service at port 8000.
        if (!incoming.url?.startsWith('http://127.0.0.1:8000/')) {
          outgoing.writeHead(403).end();
          return;
        }
        const url = new URL(incoming.url);
        const upstream = request({ hostname: '127.0.0.1', port, path: url.pathname + url.search,
          method: incoming.method, headers: incoming.headers }, response => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        });
        upstream.on('error', () => outgoing.destroy());
        incoming.pipe(upstream);
      });
      proxy.on('connect', (_, socket) => socket.destroy());
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const address = proxy.address();
      if (!address || typeof address === 'string') throw new Error('Could not bind QA proxy');
      const extension = resolve('.output/chrome-mv3');
      let origin = '';
      const launch = async () => {
        context = await chromium.launchPersistentContext(resolve(folder, 'chromium'), {
          channel: 'chromium', headless: true, executablePath: process.env.QA_CHROMIUM,
          locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light',
          proxy: { server: `http://127.0.0.1:${address.port}`, bypass: '<-loopback>' },
          args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
            '--disable-background-networking', '--disable-component-update'],
        });
        const worker = context.serviceWorkers().find(item => item.url().endsWith('/background.js')) ??
          await context.waitForEvent('serviceworker', item => item.url().endsWith('/background.js'));
        await worker.evaluate(() => {
          self.addEventListener('unhandledrejection', event => console.error('QA service worker rejection', event.reason));
          self.addEventListener('error', event => console.error('QA service worker error', event.message));
        });
        origin = worker.url().replace(/\/background\.js$/, '');
        if (!/^chrome-extension:\/\/[a-z]{32}$/.test(origin)) throw new Error('Production extension worker did not start');
        context.on('console', message => {
          const source = message.location().url;
          // Only monitor app/fixture surfaces. Chromium's internal telemetry is blocked by the proxy.
          if (message.type() === 'error' && (source.startsWith(origin) || message.page()?.url().startsWith(origin))) {
            problems.push(`console: ${message.text()}`);
          }
        });
        context.on('weberror', error => problems.push(`exception: ${error.error().message}`));
        context.on('requestfailed', req => {
          if ((req.url().includes('127.0.0.1:8000') || req.url().startsWith(origin)) && req.failure()?.errorText !== 'net::ERR_ABORTED')
            problems.push(`network: ${req.method()} ${req.url()} ${req.failure()?.errorText}`);
        });
        context.on('response', response => {
          if (response.url().includes('127.0.0.1:8000') && response.status() >= 400)
            problems.push(`HTTP ${response.status()}: ${response.url()}`);
        });
        return worker;
      };
      let worker = await launch();
      const qa: QA = {
        get context() { return context!; },
        get origin() { return origin; },
        async open(entry, query = '') {
          const page = await context!.newPage();
          await page.clock.setFixedTime(new Date('2026-12-29T12:00:00Z'));
          await page.goto(`${origin}/${entry}.html${query}`);
          return page;
        },
        async inspect() { return (await fetch(backendUrl() + '/qa/state')).json(); },
        async scenario(scenario, attempts) {
          const response = await fetch(backendUrl() + '/qa/scenario', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scenario, attempts }) });
          if (!response.ok) throw new Error('Could not install QA scenario');
        },
        async state() { return worker.evaluate(() => chrome.storage.local.get(null)); },
        async restartBackend() {
          await stopBackend('SIGKILL');
          await startBackend();
        },
        async restartBrowser() {
          await context!.close();
          worker = await launch();
        },
      };
      await use(qa);
    } finally {
      if (context) await context.close();
      if (proxy) { proxy.closeAllConnections(); proxy.close(); }
      await stopBackend();
      await rm(folder, { recursive: true, force: true, maxRetries: 3 });
      await info.attach('browser-diagnostics', { body: JSON.stringify({ problems, backend: stderr }, null, 2), contentType: 'application/json' });
      if (info.status === 'passed') expect(problems).toEqual([]);
    }
  },
});

export { expect };
