# Browser regression QA

Install the frontend and backend dependencies, then install Playwright Chromium.

```sh
npm ci
python3 -m venv backend/.venv
backend/.venv/bin/python -m pip install -r backend/requirements.txt
npx playwright install chromium --no-shell
```

| Command | Coverage |
|---|---|
| `npm run qa:quick` | TypeScript, Vitest, and isolated offline pytest |
| `npm run test:e2e` | Production Chrome build and the complete Playwright suite |
| `npm run qa:visual` | Production build and the visual workflows, with a separate report |
| `npm run qa` | Compilation, frontend and backend tests, production build, Playwright, and accessibility checks |
| `npm run qa:report` | Regenerate the consolidated local report from existing results |

The runner requires permission to bind local TCP sockets and launch Chromium. Set `QA_PYTHON` to use an interpreter other than `backend/.venv/bin/python`. Use `npx playwright test -g 'pattern'` for an individual browser regression after building.

## Isolation

Each test gets a temporary Chromium profile and a temporary FastAPI process with its own SQLite database and checkpoint file. The unpacked production MV3 extension runs in Playwright Chromium. A loopback-only proxy forwards the extension’s fixed backend address to the fixture's ephemeral port. The proxy denies other destinations and HTTPS tunnels. Playwright fulfills sanitized LinkedIn and Gmail URLs locally. Python disables dotenv loading, accepts only synthetic provider configuration, disables production schedulers, and rejects outbound socket connections. Every fixture removes its own temporary directory after the browser and backend exit.

Tests exercise the actual content script, background worker, Chrome storage, IndexedDB, entrypoint pages, and FastAPI endpoints. The Radar graph, checkpoints, ledgers, and ranking run normally. Browser tests replace the external retrieval callback and AI response transport with fixtures. Provider protocol, source validation, and broader edge cases continue to run in pytest and Vitest.

## Reports and visual review

Open `qa-report/index.html` for command logs, failed assertions, accessibility checks, and pytest skip reasons. The Playwright HTML report contains screenshots and traces. The machine-readable browser report is `test-results/qa-results.json`. The visual-only command writes its browser report to `playwright-visual-report/`.

Review `qa-report/gallery.html` after the complete suite or `qa-report/visual-gallery.html` after a visual run. Accept screenshots individually by copying the approved candidate to the platform folder in `qa/baselines/` under its test snapshot name, for example `qa/baselines/darwin/workspace-Today-1024.png`. The generated filename prefixes identify the candidate within a gallery. The runner never creates or overwrites baselines. Set `QA_REQUIRE_BASELINES=1` to require them. Geometry assertions for viewport overflow, clipped controls and overlapping popup buttons run even without approved images.

Axe covers the popup, Saved, Contacts, Research, Today with Daily Radar, Tracker, My Profile, and Settings. Critical and serious findings fail QA. The report also lists lower-severity findings by rule and affected view.

The former expected failures are ordinary regressions. Popup layout is tested at 320, 340, 360, and 400 px. The bare IBM hiring sentence is tested from capture through Saved, company tools, Discover, and Tracker.

## Regression policy

- Run the targeted regression after a workflow changes and run `npm run qa` before reporting a milestone complete.
- Report reproduced defects and skipped tests separately from passing tests. Keep an assertion strict when you fix a failing workflow. Document expected failures with their specific defect and remove the marker when the regression passes.
- Review visual differences before approving baseline changes. Keep existing baselines when changes are unintended.
- Label synthetic LinkedIn fixtures as synthetic. Authenticated LinkedIn verification requires an explicitly authorized live Chrome session.
- GitHub Actions runs the same offline QA and uploads logs, browser reports, screenshots, and traces. CI requires no production credentials.

## Limits

Popup and side-panel tests render the real extension URLs. Manual release checks cover the browser-owned toolbar popup width and keyboard access, native side-panel resize and tab switching, and authenticated LinkedIn author selection and permalink navigation. Verify those using a permitted Chrome session and use synthetic resumes for file workflows. The browser suite uses synthetic data and checks representative flows. Broader cases such as parent-company evidence policy, historical resume version labels, and contact identity corner cases remain in the existing lower-level suites or need additional browser scenarios. No screenshots from personal captures or profiles should be added to baselines.
