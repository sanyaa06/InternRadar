import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const mode = process.argv[2] ?? 'full';
if (!['quick', 'full', 'visual', 'report'].includes(mode)) throw new Error('Unknown QA mode');
const report = resolve('qa-report');
const python = process.env.QA_PYTHON ?? resolve('backend/.venv/bin/python');
await mkdir(report, { recursive: true });
const results = [];

async function run(label, command, args, env = process.env) {
  const file = resolve(report, `${label}.log`);
  const log = createWriteStream(file);
  const code = await new Promise(done => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      from.on('data', chunk => { to.write(chunk); log.write(chunk); });
    }
    child.on('error', error => { log.write(`${error.message}\n`); process.stderr.write(`${error.message}\n`); });
    child.once('close', status => log.end(() => done(status ?? 1)));
  });
  results.push({ label, code, log: `${label}.log` });
  return code;
}

if (mode === 'full' || mode === 'quick') {
  await run('compile', 'npm', ['run', 'compile']);
  await run('frontend', 'npm', ['run', 'test']);
  const folder = await mkdtemp(resolve(tmpdir(), 'internradar-qa-unit-'));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: folder,
      TMPDIR: folder,
      PYTHON_DOTENV_DISABLED: '1',
      INTERNRADAR_CACHE_DB: resolve(folder, 'cache.sqlite3'),
      INTERNRADAR_DISCOVERY_DB: resolve(folder, 'discovery.sqlite3'),
      INTERNRADAR_RUN_LIVE_AI: '0',
      INTERNRADAR_RUN_LIVE_DISCOVERY: '0',
      INTERNRADAR_RUN_LIVE_RESEARCH: 'off',
    };
    await run('backend', python, ['-m', 'pytest', 'backend/tests', '-q', '-rs', '--disable-warnings',
      `--junitxml=${resolve(report, 'backend.xml')}`], env);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
if (mode === 'full') await run('browser', 'npm', ['run', 'test:e2e']);
if (mode === 'visual') await run('browser-visual', 'npm', ['run', 'test:e2e', '--', '--grep',
  'layout ·|FreechargeBiz|contact discovery and company research|resume replacement|groq_partial'], {
  ...process.env, QA_BROWSER_REPORT: 'playwright-visual-report', QA_BROWSER_RESULTS: 'test-results/visual',
});
if (results.length) await writeFile(resolve(report, `${mode}.json`), JSON.stringify(results, null, 2));
const code = await run('report-generation', python, ['qa/report.py', mode]);
console.log(`\nQA report: ${resolve(report, 'index.html')}`);
process.exitCode = code || Number(results.some(result => result.code !== 0));
