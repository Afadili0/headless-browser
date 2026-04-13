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

The response **does not** include inline HTML (only paths — the page content is on disk). For a **single** provider (`booking` or `expedia`):

```json
{
  "screenshotPath": "screenshots/<uuid>-<attempt>.png",
  "htmlPath": "screenshots/<uuid>-<attempt>.html"
}
```

Set **`HTML_CAPTURE_DIR`** (e.g. `html-captures`) to store `*.html` in a folder separate from PNGs; otherwise **`htmlPath`** is next to the screenshot under **`SCREENSHOT_DIR`**. When **`SCRAPER_PROVIDER=both`**:

```json
{
  "booking": {
    "screenshotPath": "screenshots/<uuid>-<attempt>-booking.png",
    "htmlPath": "screenshots/<uuid>-<attempt>-booking.html"
  },
  "expedia": {
    "screenshotPath": "screenshots/<uuid>-<attempt>-expedia.png",
    "htmlPath": "screenshots/<uuid>-<attempt>-expedia.html"
  }
}
```

Open the files at **`htmlPath`** for the captured HTML.

### `GET /health`

Returns `{ "status": "ok", "uptime": 42.5 }`.

## Configuration

Create a **`.env`** from `.env.example`. The process reads **`process.env`** (no hardcoded defaults for these keys). [`dotenv`](https://github.com/motdotla/dotenv) is loaded once in [`src/api/server.ts`](./src/api/server.ts) (`import "dotenv/config"`); each module that needs settings validates the variables it uses. Omitting a variable or using an invalid boolean stops startup with an explicit error. Do not commit `.env`.

## Environment Variables

| Variable | Description |
|---|---|
| `PORT` | HTTP listen port |
| `HOST` | Bind address (e.g. `0.0.0.0`) |
| `NODE_ENV` | `development` or `production` (affects log formatting) |
| `HEADLESS` | `true` / `false` / `1` / `0` — run Chromium headless |
| `DEBUG` | `true` / `false` — debug logs; when true, `SLOW_MO` applies |
| `SLOW_MO` | Playwright slow-motion ms (used when `DEBUG` is true) |
| `JOB_TIMEOUT_MS` | Max time per search attempt (Playwright + Fastify request budget) |
| `MAX_RETRIES` | Extra retry attempts after the first failure |
| `STABILIZATION_MS` | Wait after results before capture |
| `SCREENSHOT_DIR` | Directory for PNG captures (relative to cwd, usually project root) |
| `HTML_CAPTURE_DIR` | Optional — directory for `*.html` files. If unset, HTML is stored next to PNGs under `SCREENSHOT_DIR`. Use e.g. `html-captures` to keep HTML in a dedicated project folder. |
| `TARGET_URL` | Booking base — **required** when `SCRAPER_PROVIDER` is `booking` or `both`; optional when `expedia` (unused) |
| `EXPEDIA_TARGET_URL` | Expedia base URL — **required** when `SCRAPER_PROVIDER` is `expedia` or `both` |
| `SCRAPER_PROVIDER` | `booking`, `expedia`, or `both` (runs Booking + Expedia in parallel, two browser contexts) |
| `BOOKING_LOGIN_ENABLED` | Enable Booking sign-in before search (`true`/`false`) |
| `BOOKING_LOGIN_EMAIL` | Booking account email used for OTP login |
| `BOOKING_OTP_TIMEOUT_MS` | Max wait for OTP email |
| `BOOKING_OTP_POLL_MS` | Poll interval for OTP inbox checks |
| `BOOKING_OTP_SENDER` | Gmail search sender filter (default `booking.com`) |
| `GMAIL_CLIENT_ID` | Google OAuth client id (required when login enabled) |
| `GMAIL_CLIENT_SECRET` | Google OAuth client secret |
| `GMAIL_REFRESH_TOKEN` | Refresh token for Gmail API access |
| `GMAIL_USER` | Gmail API user (`me` for the authenticated account) |
| `EXPEDIA_LOGIN_ENABLED` | When `SCRAPER_PROVIDER=expedia` or `both`, enable Expedia sign-in before search (`true`/`false`) |
| `EXPEDIA_LOGIN_EMAIL` | Expedia account email for OTP login |
| `EXPEDIA_OTP_TIMEOUT_MS` | Max wait for Expedia OTP email |
| `EXPEDIA_OTP_POLL_MS` | Gmail poll interval for Expedia OTP |
| `EXPEDIA_OTP_SENDER` | Gmail `from:` filter (default `expedia`) |
| `EXPEDIA_SESSION_TOKEN` | Optional `EG_SESSIONTOKEN` value to skip OTP if session still valid |
| `PROXY_SERVER` | Optional — set to enable proxy |
| `PROXY_USERNAME` | Optional proxy auth |
| `PROXY_PASSWORD` | Optional proxy auth |

### Booking OTP login

When `BOOKING_LOGIN_ENABLED=true`, the worker runs:
1. Open Booking and click **Sign in**
2. Submit `BOOKING_LOGIN_EMAIL`
3. Poll Gmail API for the latest Booking OTP mail
4. Fill OTP fields and continue
5. Return to `TARGET_URL` and execute the search flow

The login step is skipped when `BOOKING_LOGIN_ENABLED=false`.

### Expedia (search, hotel detail, optional login)

Set `SCRAPER_PROVIDER=expedia` and `EXPEDIA_TARGET_URL=https://euro.expedia.net/` (or your Expedia host). `TARGET_URL` is not required for Expedia-only mode.

Flow: optional **Sign in** (email + OTP from Gmail, same OAuth as Booking) → direct hotel search URL (occupancy + `rm1` manifests) → open matching hotel (new tab) → sync occupancy on detail URL → scroll → static HTML + full-page screenshot.

Session check: after OTP, the browser should have the **`EG_SESSIONTOKEN`** cookie on `.expedia.net`. You can optionally set `EXPEDIA_SESSION_TOKEN` to inject that cookie and skip OTP when Expedia still accepts the token.

When `EXPEDIA_LOGIN_ENABLED=false`, the search runs without signing in (public rates).

### Booking + Expedia together (`both`)

Set `SCRAPER_PROVIDER=both`, `TARGET_URL` to your Booking base, and `EXPEDIA_TARGET_URL` to your Expedia base (for example `https://euro.expedia.net/`). When **neither** Booking nor Expedia login is enabled, both scrapes run **in parallel**. If **`BOOKING_LOGIN_ENABLED`** or **`EXPEDIA_LOGIN_ENABLED`** is true, runs are **sequential** (Booking first, then Expedia) so Gmail OTP polling does not race between the two browsers. Each side returns **`screenshotPath`** and **`htmlPath`**; artifacts use the `-booking` / `-expedia` suffix on the filename (see response examples above).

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
│   └── selectors.ts      # CSS selectors (swap for different sites)
├── types/
│   └── job.ts            # Zod schemas + TS types
└── utils/
    ├── logger.ts         # Pino structured logger
    ├── gmailOtp.ts       # Gmail OAuth + payload helpers for OTP polling
    └── retry.ts          # Generic async retry w/ backoff
```

### Design Decisions

- **Reusable browser, isolated contexts** — one Chromium process stays warm; each job gets a fresh `BrowserContext` (no shared cookies/state).
- **Retry with backoff** — transient failures (network hiccup, overlay blocking click) are retried up to `MAX_RETRIES` times.
- **Overlay dismissal** — common cookie banners and sign-in modals are auto-dismissed before form interaction.
- **Anti-detection** — randomised user-agent, `webdriver` flag removed, realistic viewport & locale.
- **Proxy-ready** — set `PROXY_SERVER` to route traffic through a rotating proxy.
