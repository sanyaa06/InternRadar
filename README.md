# InternRadar — Phase 1

InternRadar is a personal Chrome extension for capturing LinkedIn opportunities and saving them locally. Phase 1 includes the side panel, Radar/Saved views, individual LinkedIn post capture, manual capture, rule-based classification, and duplicate detection.

## Requirements

- Node.js 20+
- npm
- Google Chrome

## Setup

```bash
npm install
npm run dev
```

Open `chrome://extensions`, enable Developer mode, click **Load unpacked**, and select `.output/chrome-mv3-dev`.

For a production build:

```bash
npm run build
```

Load `.output/chrome-mv3` as an unpacked extension.

## Using Phase 1

1. Open a LinkedIn feed post.
2. Click the **Capture** button attached to an individual post, or open the InternRadar side panel and use **Capture current post**.
3. If LinkedIn's DOM cannot be read reliably, use **Manual capture** and enter the post text and URL.
4. Open the **Saved** tab to search, filter, edit, or delete captures.

## Testing

```bash
npm run test
npm run compile
npm run build
```

Unit tests cover classification and duplicate URL/content detection.

## Phase 1 scope

Included: LinkedIn individual-post capture, manual fallback, Chrome local storage, classification, duplicate detection, and placeholders for Tracker, Inbox, and Insights.

Not included: Gmail monitoring, external AI APIs, authentication, FastAPI backend, automated scrolling, bulk scraping, and automated messaging.
