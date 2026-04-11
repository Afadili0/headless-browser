# Headless Browser Worker

Production-ready Node.js + Playwright service that automates hotel searches on travel sites via a real Chromium browser.

For **flow diagrams, sequence chart, and extension points**, see [ARCHITECTURE.md](./ARCHITECTURE.md).

## Quick Start

```bash
# install deps & browser
npm install
npx playwright install chromium

# run in dev mode (auto-reload)
npm run dev

# or build & run
npm run build
npm start
```

## API

### `POST /search`

```json
{
  "hotelName": "Citadines Opéra Paris",
  "checkin": "2026-05-01",
  "checkout": "2026-05-05",
  "occupancies": [
    {
      "adults": 2,
      "children": [12],
      "occupancy_index": 1
    }
  ]
}
```

Use **`checkin` / `checkout`** or **`checkIn` / `checkOut`** (YYYY-MM-DD). **`occupancies`** is one object per **room**. Each room has **`adults`**, and **`children`**: an array of ages — `[5, 7]` is two children aged 5 and 7; `[]` means no children. Optional **`occupancy_index`** is for your own ordering (1-based). The worker **aggregates** rooms/adults/children for Booking’s search form (totals across rooms). After results load, it opens **See availability** for the matching hotel and saves the **hotel detail** HTML and screenshot.

Response:

```json
{
  "html": "<full rendered HTML>",
  "screenshotPath": "screenshots/<uuid>.png"
}
```

### `GET /health`

Returns `{ "status": "ok", "uptime": 42.5 }`.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP listen port |
| `HEADLESS` | `true` | Run Chromium headless |
| `DEBUG` | `false` | Enable debug logging + slow-mo |
| `SLOW_MO` | `0` | Playwright slow-motion ms (debug mode) |
| `JOB_TIMEOUT_MS` | `60000` | Max time per search attempt |
| `MAX_RETRIES` | `2` | Additional retry attempts on failure |
| `STABILIZATION_MS` | `3000` | Extra wait after results load |
| `CHILD_AGE_YEARS` | `12` | Fallback age if a slot is missing (API should send `childAges`) |
| `SCREENSHOT_DIR` | `screenshots` | Where PNGs are saved |
| `TARGET_URL` | `https://www.booking.com` | Travel site base URL |
| `PROXY_SERVER` | — | HTTP proxy address |
| `PROXY_USERNAME` | — | Proxy auth user |
| `PROXY_PASSWORD` | — | Proxy auth password |

## Docker

```bash
docker build -t headless-worker .
docker run -p 3000:3000 headless-worker
```

## Architecture

```
src/
├── api/
│   ├── server.ts        # Fastify bootstrap + graceful shutdown
│   └── routes.ts        # POST /search, GET /health
├── browser/
│   ├── chromium.ts       # Shared browser instance + context factory
│   ├── actions.ts        # Form-fill, date-pick, scroll helpers
│   ├── scraper.ts        # Orchestrates a full search job
│   └── user-agents.ts    # UA rotation pool
├── config/
│   ├── env.ts            # Typed env-var loader
│   └── selectors.ts      # CSS selectors (swap for different sites)
├── types/
│   └── job.ts            # Zod schemas + TS types
└── utils/
    ├── logger.ts         # Pino structured logger
    └── retry.ts          # Generic async retry w/ backoff
```

### Design Decisions

- **Reusable browser, isolated contexts** — one Chromium process stays warm; each job gets a fresh `BrowserContext` (no shared cookies/state).
- **Retry with backoff** — transient failures (network hiccup, overlay blocking click) are retried up to `MAX_RETRIES` times.
- **Overlay dismissal** — common cookie banners and sign-in modals are auto-dismissed before form interaction.
- **Anti-detection** — randomised user-agent, `webdriver` flag removed, realistic viewport & locale.
- **Proxy-ready** — set `PROXY_SERVER` to route traffic through a rotating proxy.
