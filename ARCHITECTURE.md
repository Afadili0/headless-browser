# Architecture

This document describes how the headless-browser worker is structured and how a single search job flows through the system.

## Request flow

```mermaid
flowchart LR
  subgraph client
    HTTP[POST /search JSON]
  end
  subgraph api
    R[routes.ts]
    S[server.ts]
  end
  subgraph core
    J[job.ts Zod + aggregateOccupancies]
    SC[scraper.ts]
    RY[retry.ts]
  end
  subgraph browser
    CH[chromium.ts]
    A[actions.ts]
  end
  HTTP --> R
  R --> J
  R --> SC
  SC --> RY
  SC --> CH
  SC --> A
  A --> SC
  SC --> HTTP
```

## Job lifecycle (one attempt)

```mermaid
sequenceDiagram
  participant C as Client
  participant R as routes
  participant SC as scraper
  participant CH as chromium
  participant A as actions

  C->>R: POST /search body
  R->>R: SearchJobSchema.parse
  R->>SC: executeSearchJob(job)
  SC->>CH: createContext + newPage
  SC->>A: dismissOverlays, fillSearchForm, clickSearch
  A->>A: aggregateOccupancies(job)
  SC->>A: waitForResults, scrollToLoadAll
  SC->>A: clickSeeAvailabilityForHotel
  A-->>SC: Page (hotel tab)
  SC->>A: scroll, preparePageForHtmlCapture
  SC->>SC: page.content + screenshot
  SC-->>R: full result; R strips to { screenshotPath, htmlPath } (nested when both)
  R-->>C: 200 JSON
```

## Layer roles

| Layer | Responsibility |
|--------|----------------|
| **api/** | HTTP only: validate body, call scraper, map errors to status codes. |
| **types/job.ts** | Contract with callers: `occupancies[]`, dates; **aggregate** into totals for the OTA form. |
| **browser/scraper.ts** | Single orchestration script: order of steps, timeouts, output paths, retry boundary. |
| **browser/actions.ts** | All Playwright steps (no HTTP). Site-specific; update **config/selectors.ts** when Booking changes. |
| **browser/chromium.ts** | Process-level browser; **one context per job** (isolation). |
| **config/** | Env vars and CSS/data-testid strings. |
| **utils/** | Logging and generic retry/backoff. |

## Data aggregation (occupancies → form)

Booking’s main search bar expects **totals**, not per-room rows in the first step:

- `rooms` = `occupancies.length`
- `adults` = sum of `adults` across rooms
- `childAges` = `occupancies.flatMap(o => o.children)` (room order preserved)

Implemented in `aggregateOccupancies()` in `src/types/job.ts`.

## Outputs

| Output | Where |
|--------|--------|
| HTML | Files on disk at `htmlPath` (not inlined in JSON). |
| PNG + HTML | PNGs: `SCREENSHOT_DIR`. HTML: optional `HTML_CAPTURE_DIR`, else same as screenshots. API JSON: `screenshotPath` and `htmlPath` only. |

## Build / run

- **Source:** `src/**/*.ts`
- **Compile:** `npm run build` → `dist/`
- **Production entry:** `node dist/api/server.js` (see `package.json` `main`).

## Extension points

- **Another OTA:** New selectors module + replace or branch `actions.ts`; keep `job` shape or add a `site` field.
- **Queue:** Call `executeSearchJob` from a worker consumer instead of (or in addition to) HTTP.
- **Persist HTML:** Write `html` to object storage in `routes.ts` or `scraper.ts` after capture (not implemented by default).
