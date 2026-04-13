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
import { childLogger } from "../utils/logger";
import { withRetry } from "../utils/retry";
import type { SearchJob, SearchResult, JobMeta } from "../types/job";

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
const targetUrl = mustStr("TARGET_URL");
const screenshotDir = mustStr("SCREENSHOT_DIR");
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

export async function executeSearchJob(job: SearchJob): Promise<SearchResult> {
  const jobId = randomUUID();
  const log = childLogger({ component: "scraper", jobId });

  log.info({ job }, "starting search job");

  return withRetry(
    (attempt) => runSingleAttempt(job, { jobId, attempt, startedAt: Date.now() }),
    { maxRetries, label: `search:${job.hotelName}` },
  );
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

  const context = await createContext();
  let page = await context.newPage();

  try {
    page.setDefaultTimeout(jobTimeoutMs);

    log.info({ url: targetUrl }, "navigating to target site");
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    await dismissBlockingOverlays(page);
    if (bookingLoginEnabled && bookingLoginConfig) {
      await loginBookingWithEmailOtp(page, bookingLoginConfig);
      await page.goto(targetUrl, {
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

    const html = await page.content();

    await fs.mkdir(screenshotDir, { recursive: true });
    const screenshotFile = `${meta.jobId}-${meta.attempt}.png`;
    const screenshotPath = path.join(screenshotDir, screenshotFile);

    await page.screenshot({ path: screenshotPath, fullPage: true });
    log.info({ screenshotPath }, "screenshot saved");

    const elapsed = Date.now() - meta.startedAt;
    log.info({ elapsedMs: elapsed }, "search job completed");

    return { html, screenshotPath };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}
