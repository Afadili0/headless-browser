import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createContext } from "./chromium";
import {
  dismissBlockingOverlays,
  fillSearchForm,
  clickSearch,
  waitForResults,
  scrollToLoadAll,
  clickSeeAvailabilityForHotel,
  preparePageForHtmlCapture,
  loginBookingWithEmailOtp,
  type BookingEmailOtpConfig,
} from "./actions";
import {
  openExpediaHotelDetailFromResults,
  prepareExpediaPageForCapture,
  getExpediaStaticHtml,
  runExpediaSearchResultsStep,
  scrollExpediaPageForCapture,
  syncExpediaHotelDetailOccupancy,
  waitForExpediaPageStable,
  loginExpediaWithEmailOtp,
  type ExpediaEmailOtpConfig,
} from "./expedia";
import { childLogger } from "../utils/logger";
import { withRetry } from "../utils/retry";
import type {
  SearchJob,
  SearchResult,
  SearchResultSingle,
  JobMeta,
} from "../types/job";

function mustStr(name: string): string {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") {
    throw new Error(`Missing or empty environment variable: ${name}`);
  }
  return String(raw).trim();
}

function mustInt(name: string): number {
  const n = Number.parseInt(mustStr(name), 10);
  if (Number.isNaN(n)) {
    throw new Error(`Invalid integer for ${name}`);
  }
  return n;
}

function mustBool(name: string): boolean {
  const v = mustStr(name).toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  throw new Error(
    `${name} must be true/false, 1/0, or yes/no (got ${process.env[name]})`,
  );
}

const maxRetries = mustInt("MAX_RETRIES");
const jobTimeoutMs = mustInt("JOB_TIMEOUT_MS");
const stabilizationMs = mustInt("STABILIZATION_MS");
const scraperProvider = (process.env.SCRAPER_PROVIDER ?? "booking")
  .trim()
  .toLowerCase();

/** Booking base when `booking` or `both`. Unused when `expedia` only (may be left unset). */
const targetUrl =
  scraperProvider === "expedia"
    ? (process.env.TARGET_URL ?? "").trim()
    : mustStr("TARGET_URL");
const screenshotDir = mustStr("SCREENSHOT_DIR");
/** When set, HTML files are written here (relative to process cwd, e.g. `html-captures`). Otherwise same as `SCREENSHOT_DIR`. */
const htmlCaptureDir =
  process.env.HTML_CAPTURE_DIR?.trim() || screenshotDir;

if (scraperProvider === "expedia" || scraperProvider === "both") {
  mustStr("EXPEDIA_TARGET_URL");
}

/** Expedia site base — always **`EXPEDIA_TARGET_URL`** for `expedia` and `both`. */
function getExpediaTargetUrl(): string {
  return mustStr("EXPEDIA_TARGET_URL");
}

const bookingLoginEnabled = mustBool("BOOKING_LOGIN_ENABLED");

const bookingLoginConfig: BookingEmailOtpConfig | null = bookingLoginEnabled
  ? {
      email: mustStr("BOOKING_LOGIN_EMAIL"),
      gmailClientId: mustStr("GMAIL_CLIENT_ID"),
      gmailClientSecret: mustStr("GMAIL_CLIENT_SECRET"),
      gmailRefreshToken: mustStr("GMAIL_REFRESH_TOKEN"),
      gmailUser: process.env.GMAIL_USER?.trim() || "me",
      senderFilter: process.env.BOOKING_OTP_SENDER?.trim() || "booking.com",
      otpTimeoutMs: mustInt("BOOKING_OTP_TIMEOUT_MS"),
      otpPollMs: mustInt("BOOKING_OTP_POLL_MS"),
    }
  : null;

const expediaLoginEnabled =
  (scraperProvider === "expedia" || scraperProvider === "both") &&
  (() => {
    const v = process.env.EXPEDIA_LOGIN_ENABLED?.trim().toLowerCase();
    return v === "true" || v === "1" || v === "yes";
  })();

const expediaLoginConfig: ExpediaEmailOtpConfig | null =
  (scraperProvider === "expedia" || scraperProvider === "both") &&
  expediaLoginEnabled
    ? {
        email: mustStr("EXPEDIA_LOGIN_EMAIL"),
        gmailClientId: mustStr("GMAIL_CLIENT_ID"),
        gmailClientSecret: mustStr("GMAIL_CLIENT_SECRET"),
        gmailRefreshToken: mustStr("GMAIL_REFRESH_TOKEN"),
        gmailUser: process.env.GMAIL_USER?.trim() || "me",
        senderFilter: process.env.EXPEDIA_OTP_SENDER?.trim() || "expedia",
        otpTimeoutMs: mustInt("EXPEDIA_OTP_TIMEOUT_MS"),
        otpPollMs: mustInt("EXPEDIA_OTP_POLL_MS"),
        sessionTokenCookie: process.env.EXPEDIA_SESSION_TOKEN?.trim() || undefined,
      }
    : null;

function artifactBaseName(meta: JobMeta, tag?: "booking" | "expedia"): string {
  const suffix = tag ? `-${tag}` : "";
  return `${meta.jobId}-${meta.attempt}${suffix}`;
}

async function runBookingScrape(
  job: SearchJob,
  meta: JobMeta,
  bookingBaseUrl: string,
  tag?: "booking" | "expedia",
): Promise<SearchResultSingle> {
  const log = childLogger({
    component: "scraper",
    jobId: meta.jobId,
    attempt: meta.attempt,
  });
  const context = await createContext();
  let page = await context.newPage();
  let html = "";
  try {
    page.setDefaultTimeout(jobTimeoutMs);
    log.info({ url: bookingBaseUrl }, "navigating to Booking");
    await page.goto(bookingBaseUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    await dismissBlockingOverlays(page);
    if (bookingLoginEnabled && bookingLoginConfig) {
      await loginBookingWithEmailOtp(page, bookingLoginConfig);
      await page.goto(bookingBaseUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      await dismissBlockingOverlays(page);
    }
    await fillSearchForm(page, job);
    await clickSearch(page);
    await waitForResults(page, jobTimeoutMs);
    await scrollToLoadAll(page);

    log.info({ hotelName: job.hotelName }, "opening hotel detail from results");
    page = await clickSeeAvailabilityForHotel(page, job.hotelName);

    await scrollToLoadAll(page);

    log.info({ stabilizationMs }, "waiting for stabilization");
    await page.waitForTimeout(stabilizationMs);

    await preparePageForHtmlCapture(page);
    html = await page.content();

    await fs.mkdir(screenshotDir, { recursive: true });
    await fs.mkdir(htmlCaptureDir, { recursive: true });
    const base = artifactBaseName(meta, tag);
    const screenshotPath = path.join(screenshotDir, `${base}.png`);
    const htmlPath = path.join(htmlCaptureDir, `${base}.html`);
    await fs.writeFile(htmlPath, html, "utf8");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    log.info({ screenshotPath, htmlPath }, "booking screenshot and HTML saved");

    return { html, screenshotPath, htmlPath };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

async function runExpediaScrape(
  job: SearchJob,
  meta: JobMeta,
  expediaBaseUrl: string,
  tag?: "booking" | "expedia",
): Promise<SearchResultSingle> {
  const log = childLogger({
    component: "scraper",
    jobId: meta.jobId,
    attempt: meta.attempt,
  });
  const context = await createContext();
  let page = await context.newPage();
  let html = "";
  try {
    page.setDefaultTimeout(jobTimeoutMs);
    log.info({ url: expediaBaseUrl }, "navigating to Expedia");
    await page.goto(expediaBaseUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    if (expediaLoginEnabled && expediaLoginConfig) {
      await loginExpediaWithEmailOtp(page, expediaLoginConfig, expediaBaseUrl);
    }
    await runExpediaSearchResultsStep(page, job, expediaBaseUrl, jobTimeoutMs);
    page = await openExpediaHotelDetailFromResults(
      page,
      job.hotelName,
      jobTimeoutMs,
    );
    await syncExpediaHotelDetailOccupancy(page, job);
    await scrollExpediaPageForCapture(page);
    await waitForExpediaPageStable(page);
    await prepareExpediaPageForCapture(page);
    html = await getExpediaStaticHtml(page);

    log.info({ stabilizationMs }, "waiting for stabilization");
    await page.waitForTimeout(stabilizationMs);

    await fs.mkdir(screenshotDir, { recursive: true });
    await fs.mkdir(htmlCaptureDir, { recursive: true });
    const base = artifactBaseName(meta, tag);
    const screenshotPath = path.join(screenshotDir, `${base}.png`);
    const htmlPath = path.join(htmlCaptureDir, `${base}.html`);
    await fs.writeFile(htmlPath, html, "utf8");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    log.info({ screenshotPath, htmlPath }, "expedia screenshot and HTML saved");

    return { html, screenshotPath, htmlPath };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

async function runSingleAttempt(
  job: SearchJob,
  meta: JobMeta,
): Promise<SearchResult> {
  const log = childLogger({
    component: "scraper",
    jobId: meta.jobId,
    attempt: meta.attempt,
  });

  if (scraperProvider === "both") {
    const otpWouldRace =
      bookingLoginEnabled || expediaLoginEnabled;
    if (otpWouldRace) {
      log.info(
        "running Booking then Expedia sequentially (both poll Gmail for OTP; parallel runs race the inbox)",
      );
      const booking = await runBookingScrape(job, meta, targetUrl, "booking");
      const expedia = await runExpediaScrape(
        job,
        meta,
        getExpediaTargetUrl(),
        "expedia",
      );
      const elapsed = Date.now() - meta.startedAt;
      log.info(
        { elapsedMs: elapsed },
        "search job completed (both providers, sequential login)",
      );
      return { booking, expedia };
    }
    log.info("running Booking + Expedia in parallel");
    const [booking, expedia] = await Promise.all([
      runBookingScrape(job, meta, targetUrl, "booking"),
      runExpediaScrape(job, meta, getExpediaTargetUrl(), "expedia"),
    ]);
    const elapsed = Date.now() - meta.startedAt;
    log.info({ elapsedMs: elapsed }, "search job completed (both providers)");
    return { booking, expedia };
  }

  if (scraperProvider === "expedia") {
    const r = await runExpediaScrape(job, meta, getExpediaTargetUrl());
    const elapsed = Date.now() - meta.startedAt;
    log.info({ elapsedMs: elapsed }, "search job completed");
    return r;
  }

  const r = await runBookingScrape(job, meta, targetUrl);
  const elapsed = Date.now() - meta.startedAt;
  log.info({ elapsedMs: elapsed }, "search job completed");
  return r;
}

export async function executeSearchJob(job: SearchJob): Promise<SearchResult> {
  const jobId = randomUUID();
  const log = childLogger({ component: "scraper", jobId });

  log.info({ job }, "starting search job");

  return withRetry(
    (attempt) => runSingleAttempt(job, { jobId, attempt, startedAt: Date.now() }),
    { maxRetries, label: `search:${job.hotelName}` },
  );
}
