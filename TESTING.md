# Testing the headless browser worker

This document is a hands-on guide for running the service locally and calling it with `curl`. For architecture and env reference, see [README.md](./README.md).

## Prerequisites

- Node.js 20+
- From the project root:

```bash
npm install
npx playwright install chromium
cp .env.example .env
```

Edit **`.env`** with real values (targets, timeouts, Gmail if you use OTP login). **Do not commit `.env`.**

## Start the server

```bash
npm run dev
```

Or production-style:

```bash
npm run build && npm start
```

Default URL: **`http://localhost:3000`** (override with `PORT` / `HOST` in `.env`).

After changing **`SCRAPER_PROVIDER`** or other env vars, **restart** the process so new values load.

---

## 1. Health check

Confirms the HTTP server is up (no browser work yet).

```bash
curl -sS http://localhost:3000/health | jq .
```

Expected shape: `{ "status": "ok", "uptime": <seconds> }`.

---

## 2. Choosing what to test: `SCRAPER_PROVIDER`

The **same codebase** supports three modes. Switch mode by setting **`SCRAPER_PROVIDER`** in `.env` and restarting.

| `SCRAPER_PROVIDER` | Meaning | Typical `.env` URLs |
|--------------------|---------|----------------------|
| `booking` | Booking.com only | `TARGET_URL=https://www.booking.com` |
| `expedia` | Expedia only | **`EXPEDIA_TARGET_URL`** = Expedia base (e.g. `https://euro.expedia.net/`). `TARGET_URL` is not used. |
| `both` | Booking then Expedia in one job | `TARGET_URL` = Booking base, **`EXPEDIA_TARGET_URL`** = Expedia base |

When **`both`** and **either** login flag is on, the worker runs **Booking first, then Expedia** (so Gmail OTP flows do not race). With **no** logins on either side, the two scrapes can run in parallel.

---

## 3. Request body: `POST /search`

`checkin` / `checkout` (or `checkIn` / `checkOut`) must be **`YYYY-MM-DD`**. `occupancies` is one object per room (see [README](./README.md)).

Example minimal payload (hotel name below includes an apostrophe in `d'Anfa`):

```json
{
  "hotelName": "Hôtel Club Val d'Anfa Casablanca Ocean view",
  "checkin": "2026-06-01",
  "checkout": "2026-06-03",
  "occupancies": [
    { "adults": 2, "children": [], "occupancy_index": 1 }
  ]
}
```

### Hotel name with an apostrophe (e.g. `d'Anfa`)

In **bash**, put the JSON in single quotes and escape a single quote inside the name as **`'\''`**:

```text
'Hôtel Club Val d'\''Anfa Casablanca Ocean view'
```

---

## 4. Response JSON (what to expect)

The API **does not** return inline HTML. It returns **paths** only:

- **`htmlPath`** — full HTML page written on disk during the job  
- **`screenshotPath`** — full-page PNG  

Open **`htmlPath`** in an editor or browser to inspect the capture.

---

## 5. `curl` examples

### Single provider (`booking` or `expedia`)

```bash
curl -sS -X POST "http://localhost:3000/search" \
  -H "content-type: application/json" \
  -d '{
    "hotelName": "Hôtel Club Val d'\''Anfa Casablanca Ocean view",
    "checkin": "2026-06-01",
    "checkout": "2026-06-03",
    "occupancies": [
      { "adults": 2, "children": [], "occupancy_index": 1 }
    ]
  }' | jq .
```

**Does this save the HTML?** The **worker saves** the HTML file on the server when the scrape finishes (under `SCREENSHOT_DIR` or `HTML_CAPTURE_DIR`). This `curl` only **prints** the JSON response to your terminal (including `htmlPath`). It does **not** create a new file in your current shell directory unless you redirect (e.g. `> response.json`) or open the path shown in `htmlPath`.

Print only the HTML file path:

```bash
curl -sS -X POST "http://localhost:3000/search" \
  -H "content-type: application/json" \
  -d '{"hotelName":"Hôtel Club Val d'\''Anfa Casablanca Ocean view","checkin":"2026-06-01","checkout":"2026-06-03","occupancies":[{"adults":2,"children":[],"occupancy_index":1}]}' \
  | jq -r '.htmlPath'
```

### Both providers (`SCRAPER_PROVIDER=both`)

Response is nested: **`booking`** and **`expedia`**, each with **`htmlPath`** and **`screenshotPath`**.

```bash
curl -sS -X POST "http://localhost:3000/search" \
  -H "content-type: application/json" \
  -d '{"hotelName":"Hôtel Club Val d'\''Anfa Casablanca Ocean view","checkin":"2026-06-01","checkout":"2026-06-03","occupancies":[{"adults":2,"children":[],"occupancy_index":1}]}' \
  | jq .
```

Paths only:

```bash
curl -sS -X POST "http://localhost:3000/search" \
  -H "content-type: application/json" \
  -d '{"hotelName":"Hôtel Club Val d'\''Anfa Casablanca Ocean view","checkin":"2026-06-01","checkout":"2026-06-03","occupancies":[{"adults":2,"children":[],"occupancy_index":1}]}' \
  | jq -r '.booking.htmlPath, .expedia.htmlPath'
```

Copy captures to fixed names (optional):

```bash
resp=$(curl -sS -X POST "http://localhost:3000/search" \
  -H "content-type: application/json" \
  -d '{"hotelName":"Hôtel Club Val d'\''Anfa Casablanca Ocean view","checkin":"2026-06-01","checkout":"2026-06-03","occupancies":[{"adults":2,"children":[],"occupancy_index":1}]}')

cp "$(echo "$resp" | jq -r '.booking.htmlPath')" ./booking-last.html
cp "$(echo "$resp" | jq -r '.expedia.htmlPath')" ./expedia-last.html
```

### Saving the full JSON to a file (debugging)

If you want to inspect the full response without shell limits on huge strings:

```bash
curl -sS -X POST "http://localhost:3000/search" \
  -H "content-type: application/json" \
  -d '{"hotelName":"Hôtel Club Val d'\''Anfa Casablanca Ocean view","checkin":"2026-06-01","checkout":"2026-06-03","occupancies":[{"adults":2,"children":[],"occupancy_index":1}]}' \
  -o response.json

jq . response.json
```

---

## 6. Where files are written

- **`SCREENSHOT_DIR`** — PNGs (default `screenshots/` in the project, relative to cwd).  
- **`HTML_CAPTURE_DIR`** — if set, `*.html` here; otherwise HTML sits next to PNGs under `SCREENSHOT_DIR`.  

Paths in the JSON are relative to the process working directory (usually the project root when you run `npm run dev`).

---

## 7. Quick checklist

1. `.env` present and valid; **`SCRAPER_PROVIDER`** matches what you want to test.  
2. For **`both`**: set **`EXPEDIA_TARGET_URL`** (and **`TARGET_URL`** → Booking).  
3. Server running; **`GET /health`** OK.  
4. **`POST /search`** with JSON body; read **`htmlPath`** (and nested paths when **`both`**).  
5. Open the HTML files on disk — that is the captured page.
