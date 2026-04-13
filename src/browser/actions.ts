import type { BrowserContext, Locator, Page } from "playwright";
import { SELECTORS } from "../config/selectors";
import { childLogger } from "../utils/logger";
import { aggregateOccupancies, type SearchJob } from "../types/job";

const log = childLogger({ component: "actions" });

export interface BookingEmailOtpConfig {
  email: string;
  gmailClientId: string;
  gmailClientSecret: string;
  gmailRefreshToken: string;
  gmailUser?: string;
  senderFilter?: string;
  otpTimeoutMs: number;
  otpPollMs: number;
}

interface GmailMessagePart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailMessagePart[];
  headers?: Array<{ name?: string; value?: string }>;
}

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf8");
}

function flattenGmailPayload(part?: GmailMessagePart): string {
  if (!part) return "";
  const own = part.body?.data ? decodeBase64Url(part.body.data) : "";
  const nested = (part.parts ?? []).map(flattenGmailPayload).join("\n");
  return `${own}\n${nested}`.trim();
}

function extractOtpCode(emailBody: string): string | null {
  const text = emailBody.toUpperCase();
  const specificPatterns = [
    /(?:CODE|OTP|VERIFICATION CODE|SECURITY CODE)[^A-Z0-9]{0,20}([A-Z0-9]{6})/i,
    /USE[^A-Z0-9]{0,20}([A-Z0-9]{6})[^A-Z0-9]{0,20}(?:TO|FOR)\s+(?:SIGN|VERIFY)/i,
    /THIS IS YOUR UNIQUE CODE[^A-Z0-9]{0,30}([A-Z0-9]{6})/i,
  ];
  for (const re of specificPatterns) {
    const m = text.match(re);
    if (m?.[1]) return m[1];
  }
  // Last fallback: exactly 6 chars in a standalone line.
  const lineMatch = text.match(/^\s*([A-Z0-9]{6})\s*$/m);
  if (lineMatch?.[1]) return lineMatch[1];
  return null;
}

function extractOtpCodeFromSubject(subject: string): string | null {
  const s = subject.toUpperCase();
  const patterns = [
    /BOOKING\.COM\s*[-:]\s*([A-Z0-9]{6})\s+IS YOUR VERIFICATION CODE/i,
    /\b([A-Z0-9]{6})\b.*\bVERIFICATION CODE\b/i,
    /\bCODE\b[^A-Z0-9]{0,20}([A-Z0-9]{6})/i,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

async function getGmailAccessToken(cfg: BookingEmailOtpConfig): Promise<string> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.gmailClientId,
      client_secret: cfg.gmailClientSecret,
      refresh_token: cfg.gmailRefreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gmail token exchange failed (${res.status}): ${body}`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error("Gmail token response missing access_token");
  }
  return json.access_token;
}

async function pollBookingOtpFromGmail(
  cfg: BookingEmailOtpConfig,
  requestedAtMs: number,
): Promise<string> {
  const startedAt = Date.now();
  const accessToken = await getGmailAccessToken(cfg);
  const user = cfg.gmailUser?.trim() || "me";
  const sender = cfg.senderFilter?.trim() || "booking.com";
  while (Date.now() - startedAt < cfg.otpTimeoutMs) {
    const afterSec = Math.max(0, Math.floor((requestedAtMs - 60_000) / 1000));
    const q = `from:${sender} after:${afterSec}`;
    const listRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(user)}/messages?maxResults=8&q=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!listRes.ok) {
      const body = await listRes.text();
      throw new Error(`Gmail messages list failed (${listRes.status}): ${body}`);
    }
    const listJson = (await listRes.json()) as { messages?: Array<{ id: string }> };
    let newestMatch: { code: string; internalDate: number } | null = null;
    for (const msg of listJson.messages ?? []) {
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(user)}/messages/${encodeURIComponent(msg.id)}?format=full`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!msgRes.ok) continue;
      const msgJson = (await msgRes.json()) as {
        payload?: GmailMessagePart;
        snippet?: string;
        internalDate?: string;
      };
      const internalDate = Number.parseInt(msgJson.internalDate ?? "0", 10);
      // Ignore stale OTP messages from earlier login attempts.
      if (!Number.isNaN(internalDate) && internalDate < requestedAtMs - 30_000) {
        continue;
      }
      const subject =
        msgJson.payload?.headers
          ?.find((h) => h.name?.toLowerCase() === "subject")
          ?.value?.toLowerCase() ?? "";
      if (!/code|otp|verify|verification|booking/i.test(subject)) {
        continue;
      }
      const subjectOtp = extractOtpCodeFromSubject(subject);
      if (subjectOtp) {
        if (!newestMatch || internalDate > newestMatch.internalDate) {
          newestMatch = { code: subjectOtp, internalDate };
        }
        continue;
      }
      const bodyText =
        `${msgJson.snippet ?? ""}\n${flattenGmailPayload(msgJson.payload)}`.trim();
      if (!/booking|verification|verify|sign in|securely sign in/i.test(bodyText)) {
        continue;
      }
      const otp = extractOtpCode(bodyText);
      if (otp && (!newestMatch || internalDate > newestMatch.internalDate)) {
        newestMatch = { code: otp, internalDate };
      }
    }
    if (newestMatch) return newestMatch.code;
    await new Promise((r) => setTimeout(r, cfg.otpPollMs));
  }
  throw new Error("Timed out waiting for Booking OTP email");
}

async function hasBookingAuthCookies(page: Page): Promise<boolean> {
  const cookies = await page.context().cookies("https://www.booking.com");
  const valid = cookies.filter(
    (c) =>
      /^bkng_sso_(auth|session|ses)/i.test(c.name) &&
      (!c.expires || c.expires > Date.now() / 1000),
  );
  const names = new Set(valid.map((c) => c.name.toLowerCase()));
  // One cookie alone can be a transient challenge token; require a stronger set.
  return (
    names.has("bkng_sso_auth") &&
    (names.has("bkng_sso_session") || names.has("bkng_sso_ses"))
  );
}

async function canOpenAccountDashboard(page: Page): Promise<boolean> {
  const probe = await page.context().newPage();
  try {
    await probe.goto("https://account.booking.com/mydashboard.html", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await probe.waitForTimeout(1200);
    const url = probe.url();
    if (/sign-in|otp|verify|challenge/i.test(url)) return false;
    const signedInUi = await probe
      .locator(
        '[data-testid="header-user-menu-button"], a[href*="logout"], a[href*="mydashboard"], a:has-text("Genius")',
      )
      .first()
      .isVisible()
      .catch(() => false);
    const signInUi = await probe
      .locator('a:has-text("Sign in"), a[href*="sign-in"]')
      .first()
      .isVisible()
      .catch(() => false);
    return signedInUi && !signInUi;
  } finally {
    await probe.close().catch(() => {});
  }
}

async function isLoggedInOnBooking(page: Page): Promise<boolean> {
  const accountSignals = [
    '[data-testid="header-user-menu-button"]',
    'a[href*="mydashboard"]',
    'a[href*="myaccount"]',
    'a:has-text("Genius Level")',
    'a:has-text("Your account")',
  ];
  let hasHeaderSignal = false;
  for (const sel of accountSignals) {
    if (await page.locator(sel).first().isVisible().catch(() => false)) {
      hasHeaderSignal = true;
      break;
    }
  }
  const signInVisible = await page
    .locator('a:has-text("Sign in"), a[data-testid="header-sign-in-button"]')
    .first()
    .isVisible()
    .catch(() => false);
  const authCookies = await hasBookingAuthCookies(page);
  return hasHeaderSignal && authCookies && !signInVisible;
}

export async function loginBookingWithEmailOtp(
  page: Page,
  cfg: BookingEmailOtpConfig,
): Promise<void> {
  log.info("ensuring Booking login session");
  const alreadyLogged = await isLoggedInOnBooking(page);
  if (alreadyLogged) {
    log.info("existing logged-in Booking session detected");
    return;
  }

  const signIn = page
    .locator(
      'a[href*="account.booking.com/sign-in"], a[data-testid="header-sign-in-button"], a[href*="sign-in"]',
    )
    .first();
  await signIn.click({ timeout: 20_000 });

  await page.waitForLoadState("domcontentloaded");
  const emailInput = page
    .locator('input[type="email"], input[name="username"], input[name="email"]')
    .first();
  await emailInput.waitFor({ state: "visible", timeout: 25_000 });
  await emailInput.fill(cfg.email);
  const continueBtn = page
    .locator('button[type="submit"], button:has-text("Continue"), button:has-text("Continue with email")')
    .first();
  await continueBtn.click({ timeout: 15_000 });

  const otpRequestedAt = Date.now();
  const otp = await pollBookingOtpFromGmail(cfg, otpRequestedAt);
  log.info("received OTP from Gmail, filling challenge");

  const otpFields = page.locator(
    'input[inputmode="numeric"], input[autocomplete="one-time-code"], input[name*="otp"], input[name*="code"]',
  );
  const otpCount = await otpFields.count();
  if (otpCount >= 6) {
    for (let i = 0; i < Math.min(otp.length, otpCount); i++) {
      await otpFields.nth(i).fill(otp[i] ?? "");
    }
  } else {
    await otpFields.first().fill(otp);
  }

  await page
    .locator('button[type="submit"], button:has-text("Verify"), button:has-text("Continue")')
    .first()
    .click({ timeout: 12_000 })
    .catch(() => {});

  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1800);

  // Booking occasionally shows an intermediate confirm step after OTP.
  const continueCandidates = [
    'button:has-text("Continue")',
    'button:has-text("Continue to Booking.com")',
    'a:has-text("Continue")',
    'button:has-text("Done")',
  ];
  for (const sel of continueCandidates) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(800);
      break;
    }
  }

  // Verify auth on booking.com itself (not only on account subdomain).
  // During OTP handoff Booking may already be redirecting; goto can be aborted.
  try {
    await page.goto("https://www.booking.com", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/ERR_ABORTED/i.test(msg)) throw err;
    log.debug({ err: msg }, "booking home navigation aborted by redirect; continuing");
  }
  try {
    await page.waitForURL(/booking\.com/i, { timeout: 20_000 });
  } catch {
    // keep current page and rely on downstream auth checks
  }
  await page.waitForTimeout(1200);

  const loggedIn = await isLoggedInOnBooking(page);
  const dashboardOk = await canOpenAccountDashboard(page);
  const signInVisible = await page
    .locator('a:has-text("Sign in"), a[data-testid="header-sign-in-button"]')
    .first()
    .isVisible()
    .catch(() => false);
  const authCookies = await hasBookingAuthCookies(page);

  // Be permissive when auth cookies exist: Booking header can lag or vary by locale/AB test.
  if (!loggedIn && !authCookies) {
    throw new Error(
      `OTP submitted but Booking session still appears signed out (signInVisible=${String(signInVisible)}, authCookies=${String(authCookies)}, dashboardOk=${String(dashboardOk)})`,
    );
  }
  if (!dashboardOk || signInVisible) {
    log.debug(
      {
        signInVisible,
        authCookies,
        dashboardOk,
      },
      "post-OTP checks partially inconsistent; proceeding with authenticated cookies",
    );
  }
  log.info("Booking session is authenticated");
}

/**
 * Dismiss cookie banners, sign-in prompts, and other layers that intercept
 * pointer events on the main search form (common on booking.com).
 */
export async function dismissBlockingOverlays(page: Page): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
  }

  const tryClick = async (sel: string): Promise<void> => {
    const loc = page.locator(sel).first();
    await loc.waitFor({ state: "visible", timeout: 1200 });
    await loc.click({ timeout: 3000 });
    await page.waitForTimeout(250);
  };

  const selectors = [
    "#onetrust-accept-btn-handler",
    'button[id="onetrust-accept-btn-handler"]',
    'button[aria-label="Accept All Cookies"]',
    'button[aria-label*="Dismiss sign-in"]',
    'button[aria-label="Close"]',
    '[data-testid="modal-close-button"]',
    '[data-testid="close-button"]',
    'div[role="dialog"] button[aria-label="Close"]',
    'button[aria-label="Dismiss"]',
  ];

  for (const sel of selectors) {
    try {
      await tryClick(sel);
    } catch {
      // not present
    }
  }

  try {
    await page
      .getByRole("button", { name: /accept all cookies/i })
      .first()
      .click({ timeout: 2000 });
    await page.waitForTimeout(250);
  } catch {
    // ignore
  }
}

async function focusDestinationInput(page: Page, destInput: Locator): Promise<void> {
  await destInput.scrollIntoViewIfNeeded();
  await dismissBlockingOverlays(page);

  try {
    await destInput.focus({ timeout: 8000 });
  } catch {
    await page.evaluate(
      "document.querySelector('input[name=\"ss\"]')?.focus()",
    );
  }
}

export async function fillSearchForm(
  page: Page,
  job: SearchJob,
): Promise<void> {
  log.info({ hotelName: job.hotelName }, "filling hotel search (same field as city/region)");
  const destInput = page.locator(SELECTORS.hotelSearchInput);

  await focusDestinationInput(page, destInput);
  await destInput.fill("");
  await destInput.pressSequentially(job.hotelName, { delay: 80 });
  await page.waitForTimeout(1500);

  try {
    const autocomplete = page.locator(SELECTORS.autocompleteFirstItem).first();
    await autocomplete.waitFor({ state: "visible", timeout: 4000 });
    try {
      await autocomplete.click({ timeout: 5000 });
    } catch {
      await destInput.press("ArrowDown");
      await destInput.press("Enter");
    }
  } catch {
    log.debug("no autocomplete dropdown – pressing Enter instead");
    await destInput.press("Enter");
  }

  log.info({ checkIn: job.checkIn, checkOut: job.checkOut }, "setting dates");
  await selectDates(page, job.checkIn, job.checkOut);

  const occ = aggregateOccupancies(job);
  log.info(
    {
      ...occ,
      occupancies: job.occupancies.length,
    },
    "setting occupancy (aggregated for Booking search form)",
  );
  await setOccupancy(
    page,
    occ.adults,
    occ.children,
    occ.rooms,
    occ.childAges,
  );
}

async function selectDates(
  page: Page,
  checkIn: string,
  checkOut: string,
): Promise<void> {
  try {
    const startField = page.locator(SELECTORS.datePickerCheckIn);
    await startField.click({ timeout: 3000 });
  } catch {
    log.debug("date picker trigger not found – skipping click");
  }
  await page.waitForTimeout(500);

  const checkInOk = await clickCalendarDate(page, checkIn);
  await page.waitForTimeout(300);
  const checkOutOk = await clickCalendarDate(page, checkOut);
  await page.waitForTimeout(300);

  if (!checkInOk || !checkOutOk) {
    log.debug(
      { checkIn, checkOut, checkInOk, checkOutOk },
      "calendar date cell not found; booking may keep previously selected dates",
    );
  }
}

async function clickCalendarDate(page: Page, date: string): Promise<boolean> {
  const selector = `${SELECTORS.calendarDay(date)}, td[data-date="${date}"], button[data-date="${date}"]`;
  let cell = page.locator(selector).first();

  for (let scrollAttempt = 0; scrollAttempt < 6; scrollAttempt++) {
    try {
      await cell.waitFor({ state: "visible", timeout: 2000 });
      await cell.click();
      return true;
    } catch {
      // Some variants render the date as a non-clickable span under a clickable td/button.
      const clickedViaDom = await page
        .evaluate((d: string) => {
          const direct =
            document.querySelector(`button[data-date="${d}"]`) ||
            document.querySelector(`td[data-date="${d}"]`) ||
            document.querySelector(`span[data-date="${d}"]`);
          if (!direct) return false;
          const clickable =
            (direct.closest("button, td, [role='button']") as HTMLElement | null) ||
            (direct as HTMLElement);
          clickable.click();
          return true;
        }, date)
        .catch(() => false);
      if (clickedViaDom) return true;

      log.debug({ date, scrollAttempt }, "calendar date not visible – advancing month");
      const nextBtn = page.locator(
        'button[aria-label="Next month"], button[data-testid="calendar-next"]',
      ).first();
      try {
        await nextBtn.click({ timeout: 1500 });
      } catch {
        break;
      }
      await page.waitForTimeout(400);
      cell = page.locator(selector).first();
    }
  }

  return false;
}

/**
 * Booking’s + steppers often use `aria-hidden="true"` and no usable `aria-label` on the
 * node Playwright sees. Adults/children counts are driven by `<input type="range">`
 * (e.g. `#group_adults`, `#group_children`) — set the value like a user slider.
 */
async function setChildrenCountViaRange(
  page: Page,
  target: number,
): Promise<boolean> {
  const tryFill = async (): Promise<boolean> => {
    const loc = page
      .locator(
        '[data-testid="occupancy-popup"] input#group_children, [role="dialog"] input#group_children, input#group_children',
      )
      .first();
    await loc.waitFor({ state: "attached", timeout: 5000 });
    await loc.fill(String(target));
    await loc.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(350);
    const v = parseInt(await loc.inputValue(), 10);
    return v === target;
  };

  try {
    if (await tryFill()) return true;
  } catch {
    // fall through to DOM setter
  }

  const ok = await page.evaluate((t: number) => {
    const rootEl =
      document.querySelector('[data-testid="occupancy-popup"]') ||
      document.querySelector('[role="dialog"]') ||
      document.body;
    let el = rootEl.querySelector(
      "input#group_children",
    ) as HTMLInputElement | null;
    if (!el || el.type !== "range") {
      const ranges = rootEl.querySelectorAll('input[type="range"]');
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i] as HTMLInputElement;
        const id = (r.id || "").toLowerCase();
        const nm = (r.getAttribute("name") || "").toLowerCase();
        if (
          id.includes("adult") ||
          nm.includes("adult") ||
          id.includes("group_adult")
        ) {
          continue;
        }
        if (
          id.includes("child") ||
          nm.includes("child") ||
          id.includes("group_child")
        ) {
          el = r;
          break;
        }
      }
    }
    if (!el || el.type !== "range") return false;
    const max = parseInt(el.getAttribute("max") || "10", 10);
    const min = parseInt(el.getAttribute("min") || "0", 10);
    const v = Math.min(Math.max(min, t), max);
    const proto = window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc?.set) {
      desc.set.call(el, String(v));
    } else {
      el.value = String(v);
    }
    el.setAttribute("aria-valuenow", String(v));
    el.setAttribute("value", String(v));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return parseInt(el.value, 10) === v;
  }, target);

  if (ok) await page.waitForTimeout(400);
  return ok;
}

/**
 * Same pattern as {@link setChildrenCountViaRange}: adult +/- buttons are often
 * `aria-hidden` with no stable `aria-label`; `input#group_adults` holds the value.
 */
async function setAdultsCountViaRange(
  page: Page,
  target: number,
): Promise<boolean> {
  const tryFill = async (): Promise<boolean> => {
    const loc = page
      .locator(
        '[data-testid="occupancy-popup"] input#group_adults, [role="dialog"] input#group_adults, input#group_adults',
      )
      .first();
    await loc.waitFor({ state: "attached", timeout: 5000 });
    await loc.fill(String(target));
    await loc.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(350);
    const v = parseInt(await loc.inputValue(), 10);
    return v === target;
  };

  try {
    if (await tryFill()) return true;
  } catch {
    // fall through to DOM setter
  }

  const ok = await page.evaluate((t: number) => {
    const rootEl =
      document.querySelector('[data-testid="occupancy-popup"]') ||
      document.querySelector('[role="dialog"]') ||
      document.body;
    let el = rootEl.querySelector(
      "input#group_adults",
    ) as HTMLInputElement | null;
    if (!el || el.type !== "range") {
      const ranges = rootEl.querySelectorAll('input[type="range"]');
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i] as HTMLInputElement;
        const id = (r.id || "").toLowerCase();
        const nm = (r.getAttribute("name") || "").toLowerCase();
        if (
          id.includes("child") ||
          nm.includes("child") ||
          id.includes("group_child")
        ) {
          continue;
        }
        if (
          id.includes("adult") ||
          nm.includes("adult") ||
          id.includes("group_adult")
        ) {
          el = r;
          break;
        }
      }
    }
    if (!el || el.type !== "range") return false;
    const max = parseInt(el.getAttribute("max") || "30", 10);
    const min = parseInt(el.getAttribute("min") || "1", 10);
    const v = Math.min(Math.max(min, t), max);
    const proto = window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc?.set) {
      desc.set.call(el, String(v));
    } else {
      el.value = String(v);
    }
    el.setAttribute("aria-valuenow", String(v));
    el.setAttribute("value", String(v));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return parseInt(el.value, 10) === v;
  }, target);

  if (ok) await page.waitForTimeout(400);
  return ok;
}

async function getCurrentAdultsCount(page: Page): Promise<number> {
  const n = await page.evaluate(() => {
    const el = document.querySelector(
      "input#group_adults",
    ) as HTMLInputElement | null;
    if (el?.type !== "range") return null;
    const parsed = parseInt(el.value, 10);
    return Number.isNaN(parsed) ? null : parsed;
  });
  if (n === null) {
    throw new Error("Could not read adult count from input#group_adults");
  }
  return n;
}

async function getCurrentChildrenCount(page: Page): Promise<number> {
  const n = await page.evaluate(() => {
    const el = document.querySelector(
      "input#group_children",
    ) as HTMLInputElement | null;
    if (el?.type !== "range") return null;
    const parsed = parseInt(el.value, 10);
    return Number.isNaN(parsed) ? null : parsed;
  });
  if (n === null) {
    throw new Error("Could not read children count from input#group_children");
  }
  return n;
}

/**
 * Fallback: click + in the children row — buttons may lack aria-label; walk all
 * `button` nodes and match by nearby row text (Children / Enfants).
 */
async function clickChildrenIncreaseTimes(
  page: Page,
  root: Locator | Page,
  times: number,
): Promise<void> {
  for (let i = 0; i < times; i++) {
    const clicked: boolean = await page.evaluate(`(() => {
      var rootEl = document.querySelector('[data-testid="occupancy-popup"]')
        || document.querySelector('[role="dialog"]')
        || document.body;
      var buttons = rootEl.querySelectorAll('button');
      for (var j = 0; j < buttons.length; j++) {
        var n = buttons[j];
        var a = (n.getAttribute('aria-label') || '').toLowerCase();
        var row = n.closest('div') || n.parentElement;
        var rowText = '';
        for (var k = 0; k < 8 && row; k++) {
          rowText += (row.textContent || '') + ' ';
          row = row.parentElement;
        }
        rowText = rowText.toLowerCase();
        if (/adult|adulte/.test(rowText) && !/enfant|child/.test(rowText.split('adult')[0])) {
          continue;
        }
        if (!(/enfant|child|children|mineur/.test(rowText))) continue;
        if (/adult|adulte/.test(a) && !/enfant|child/.test(a)) continue;
        var childRow = /child|enfant|children|hildren|mineur/.test(a)
          || a.indexOf('enfant') >= 0
          || (/enfant|child|children/.test(rowText) && !/decrease|diminuer|réduire|reduce/.test(a));
        var increase = /increase|augmenter|augmente|add|ajouter/.test(a)
          || a.length === 0;
        if (childRow && increase) {
          n.scrollIntoView({ block: 'center', inline: 'center' });
          n.click();
          return true;
        }
      }
      for (var j2 = 0; j2 < buttons.length; j2++) {
        var b = buttons[j2];
        var aa = (b.getAttribute('aria-label') || '').toLowerCase();
        if (/adult|adulte/.test(aa)) continue;
        if (/child|enfant|children|hildren|mineur/.test(aa) && /increase|augmenter|augmente|add|ajouter/.test(aa)) {
          b.scrollIntoView({ block: 'center', inline: 'center' });
          b.click();
          return true;
        }
      }
      return false;
    })()`);

    if (clicked) {
      await page.waitForTimeout(280);
      continue;
    }

    log.debug(
      { attempt: i + 1, of: times },
      "children + not found — locator fallback",
    );
    await clickStepperIncrease(
      page,
      root,
      /increase.*(child|enfant|children|ren)?/i,
      "hildren",
    );
    await page.waitForTimeout(200);
  }
}

/** CSS union for + steppers; FR locale uses “Augmenter…”, not “Increase…”. */
function stepperIncreaseAriaSelector(
  attrFragment: "dults" | "hildren" | "ooms",
): string {
  if (attrFragment === "hildren") {
    return [
      'button[aria-label*="Increase"][aria-label*="hildren"]',
      '[role="button"][aria-label*="Increase"][aria-label*="hildren"]',
      'button[aria-label*="Augmenter"][aria-label*="enfant"]',
      '[role="button"][aria-label*="Augmenter"][aria-label*="enfant"]',
      'button[aria-label*="Augmenter"][aria-label*="Enfants"]',
    ].join(", ");
  }
  if (attrFragment === "dults") {
    return [
      'button[aria-label*="Increase"][aria-label*="dults"]',
      '[role="button"][aria-label*="Increase"][aria-label*="dults"]',
      'button[aria-label*="Augmenter"][aria-label*="adulte"]',
      '[role="button"][aria-label*="Augmenter"][aria-label*="adulte"]',
    ].join(", ");
  }
  return `button[aria-label*="Increase"][aria-label*="${attrFragment}"], [role="button"][aria-label*="Increase"][aria-label*="${attrFragment}"]`;
}

/** Booking.com A/B tests change aria-label casing and markup; keep several paths. */
async function clickStepperIncrease(
  page: Page,
  root: Locator | Page,
  labelPattern: RegExp,
  attrFragment: "dults" | "hildren" | "ooms",
): Promise<void> {
  const attrSel = stepperIncreaseAriaSelector(attrFragment);
  const scrollOpts = { timeout: 12_000 };
  const attempts: Array<() => Promise<void>> = [
    async () => {
      const loc = root.getByRole("button", { name: labelPattern }).first();
      await loc.scrollIntoViewIfNeeded(scrollOpts);
      await loc.click({ timeout: 12_000 });
    },
    async () => {
      const loc = page.getByRole("button", { name: labelPattern }).first();
      await loc.scrollIntoViewIfNeeded(scrollOpts);
      await loc.click({ timeout: 12_000 });
    },
  ];
  if (attrFragment === "hildren") {
    attempts.push(
      async () => {
        const loc = root
          .getByRole("button", { name: /augmenter.*enfant/i })
          .first();
        await loc.scrollIntoViewIfNeeded(scrollOpts);
        await loc.click({ timeout: 12_000 });
      },
      async () => {
        const loc = page
          .getByRole("button", { name: /augmenter.*enfant/i })
          .first();
        await loc.scrollIntoViewIfNeeded(scrollOpts);
        await loc.click({ timeout: 12_000 });
      },
    );
  }
  if (attrFragment === "dults") {
    attempts.push(
      async () => {
        const loc = root
          .getByRole("button", { name: /augmenter.*adulte/i })
          .first();
        await loc.scrollIntoViewIfNeeded(scrollOpts);
        await loc.click({ timeout: 12_000 });
      },
      async () => {
        const loc = page
          .getByRole("button", { name: /augmenter.*adulte/i })
          .first();
        await loc.scrollIntoViewIfNeeded(scrollOpts);
        await loc.click({ timeout: 12_000 });
      },
    );
  }
  attempts.push(
    async () => {
      const loc = root.locator(attrSel).first();
      await loc.scrollIntoViewIfNeeded(scrollOpts);
      await loc.click({ timeout: 12_000, force: true });
    },
    async () => {
      const loc = page.locator(attrSel).first();
      await loc.scrollIntoViewIfNeeded(scrollOpts);
      await loc.click({ timeout: 12_000, force: true });
    },
  );

  let lastErr: unknown;
  for (const run of attempts) {
    try {
      await run();
      return;
    } catch (e) {
      lastErr = e;
    }
  }

  const escaped = String(labelPattern.source);
  const clicked = await page.evaluate(
    `(() => {
      const nodes = Array.from(
        document.querySelectorAll('button[aria-label], [role="button"][aria-label]'),
      );
      const re = new RegExp(${JSON.stringify(escaped)}, ${labelPattern.ignoreCase ? '"i"' : '""'});
      const btn = nodes.find((n) => re.test(n.getAttribute("aria-label") || ""));
      if (!btn) return false;
      btn.scrollIntoView({ block: "center", inline: "center" });
      (btn).click();
      return true;
    })()`,
  );
  if (clicked) return;

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Booking.com requires an age per child (“years old” dropdown). Without this,
 * the popover can block search or validation.
 */
async function selectChildAgesIfNeeded(
  page: Page,
  root: Locator | Page,
  childAges: number[],
): Promise<void> {
  if (childAges.length === 0) return;

  const scope: Locator =
    root === page ? page.locator("body") : (root as Locator);

  await page.waitForTimeout(500);

  const selects = scope.locator(SELECTORS.childAgeSelect);
  const n = await selects.count();

  const trySelectNative = async (s: Locator, age: number): Promise<boolean> => {
    const labelCandidates = [
      `${age} years old`,
      `${age} year old`,
      `${age} years`,
      String(age),
    ];
    for (const label of labelCandidates) {
      try {
        await s.selectOption({ label });
        return true;
      } catch {
        // try next label
      }
    }
    try {
      await s.selectOption({ value: String(age) });
      return true;
    } catch {
      return false;
    }
  };

  for (let i = 0; i < Math.min(n, childAges.length); i++) {
    const age = childAges[i];
    if (age === undefined) continue;
    const s = selects.nth(i);
    try {
      await s.scrollIntoViewIfNeeded();
      const ok = await trySelectNative(s, age);
      if (!ok) log.warn({ index: i, age }, "could not set native child age select");
    } catch (err) {
      log.warn({ index: i, age, err }, "child age select interaction failed");
    }
  }

  if (n >= childAges.length) return;

  for (let i = n; i < childAges.length; i++) {
    const age = childAges[i];
    if (age === undefined) continue;
    try {
      const combo = scope.getByRole("combobox").nth(i);
      await combo.waitFor({ state: "visible", timeout: 4000 });
      await combo.scrollIntoViewIfNeeded();
      await combo.click();
      await page.waitForTimeout(250);
      await page
        .getByRole("option", { name: new RegExp(`${age}`) })
        .first()
        .click({ timeout: 5000 });
    } catch {
      try {
        await scope
          .locator('[aria-haspopup="listbox"]')
          .nth(i)
          .click({ timeout: 3000 });
        await page.waitForTimeout(200);
        await page
          .getByRole("option", { name: new RegExp(`${age}`) })
          .first()
          .click({ timeout: 4000 });
      } catch {
        log.debug({ index: i }, "combobox child age not set – may already match");
      }
    }
  }
}

async function setOccupancy(
  page: Page,
  adults: number,
  children: number,
  rooms: number,
  childAges: number[],
): Promise<void> {
  try {
    const occBtn = page.locator(SELECTORS.occupancyButton);
    await occBtn.click({ timeout: 5000 });
  } catch {
    log.debug("occupancy button not found – skipping");
    return;
  }

  await page.waitForTimeout(700);

  const popup = page.locator(SELECTORS.occupancyPopup).first();
  let root: Locator | Page = page;
  try {
    await popup.waitFor({ state: "visible", timeout: 10_000 });
    root = popup;
  } catch {
    log.debug("occupancy surface not matched – using full page for steppers");
  }

  const adultsViaRange = await setAdultsCountViaRange(page, adults);
  if (!adultsViaRange) {
    const currentAdults = await getCurrentAdultsCount(page);
    const adultDiff = adults - currentAdults;
    if (adultDiff > 0) {
      for (let i = 0; i < adultDiff; i++) {
        await clickStepperIncrease(
          page,
          root,
          /increase number of adults/i,
          "dults",
        );
        await page.waitForTimeout(120);
      }
    } else if (adultDiff < 0) {
      for (let i = 0; i < Math.abs(adultDiff); i++) {
        const dec = root
          .getByRole("button", { name: /decrease number of adults/i })
          .first();
        await dec.scrollIntoViewIfNeeded();
        await dec.click({ timeout: 12_000 });
        await page.waitForTimeout(120);
      }
    }
  }

  const childrenViaRange = await setChildrenCountViaRange(page, children);
  if (!childrenViaRange) {
    const currentChildren = await getCurrentChildrenCount(page);
    if (children > currentChildren) {
      const clicksNeeded = children - currentChildren;
      await clickChildrenIncreaseTimes(page, root, clicksNeeded);
    } else if (children < currentChildren) {
      // Range path should normally handle decrements. If it doesn't, fail fast
      // instead of silently keeping stale child count from the account profile.
      throw new Error(
        `Could not reduce children count from ${currentChildren} to ${children}`,
      );
    }
  }

  await selectChildAgesIfNeeded(page, root, childAges);

  let currentRooms: number;
  try {
    const v = await root.locator("input#no_rooms").first().inputValue({
      timeout: 2500,
    });
    const n = parseInt(v, 10);
    if (Number.isNaN(n)) {
      throw new Error(`invalid no_rooms value: ${v}`);
    }
    currentRooms = n;
  } catch (e1) {
    try {
      const t = await root.locator("span#no_rooms").first().textContent();
      const digits = String(t ?? "").replace(/\D/g, "");
      const n = parseInt(digits, 10);
      if (Number.isNaN(n)) {
        throw new Error(`could not parse room count from: ${t}`);
      }
      currentRooms = n;
    } catch (e2) {
      const err = e2 instanceof Error ? e2 : new Error(String(e2));
      throw new Error(
        `Could not read room count from occupancy UI: ${err.message}`,
        { cause: e1 },
      );
    }
  }

  const roomDiff = rooms - currentRooms;
  if (roomDiff > 0) {
    for (let i = 0; i < roomDiff; i++) {
      await clickStepperIncrease(
        page,
        root,
        /increase number of rooms/i,
        "ooms",
      );
      await page.waitForTimeout(120);
    }
  } else if (roomDiff < 0) {
    for (let i = 0; i < Math.abs(roomDiff); i++) {
      const dec = root
        .getByRole("button", { name: /decrease number of rooms/i })
        .first();
      await dec.scrollIntoViewIfNeeded();
      await dec.click({ timeout: 12_000 });
      await page.waitForTimeout(120);
    }
  }

  const done = root
    .getByRole("button", { name: /done/i })
    .or(page.locator(SELECTORS.occupancyDone))
    .first();
  try {
    await done.click({ timeout: 4000 });
  } catch {
    log.debug("no Done on occupancy – pressing Escape");
    await page.keyboard.press("Escape");
  }
}

export async function clickSearch(page: Page): Promise<void> {
  log.info("clicking search");
  const btn = page.locator(SELECTORS.searchButton).first();
  await btn.click();
}

function isHotelDetailUrl(url: string): boolean {
  return /\/(hotel|hotels)\//i.test(url) && !/searchresults/i.test(url);
}

async function waitForHotelDetailPage(
  context: BrowserContext,
  serpPage: Page,
  timeoutMs: number,
): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isHotelDetailUrl(serpPage.url())) {
      return serpPage;
    }
    for (const p of context.pages()) {
      if (isHotelDetailUrl(p.url())) {
        await p.waitForLoadState("domcontentloaded");
        await p.bringToFront().catch(() => {});
        return p;
      }
    }
    await serpPage.waitForTimeout(200);
  }
  throw new Error(
    "Hotel detail page did not appear (Booking may use a new tab — check popups blocked)",
  );
}

/**
 * From the search-results page, open the hotel detail page. Booking often uses
 * `target="_blank"` on the CTA, which would leave automation on the SERP tab;
 * we strip `target` for same-tab navigation and otherwise pick the tab whose URL
 * is `/hotel/...`.
 */
export async function clickSeeAvailabilityForHotel(
  page: Page,
  hotelName: string,
): Promise<Page> {
  const needle = hotelName.trim().slice(0, 120);
  if (!needle) {
    throw new Error("hotelName is empty");
  }

  log.info({ needle }, "finding property card and See availability");

  /** Substring match (Booking may shorten titles; first ~80 chars are usually unique). */
  const key = needle.slice(0, 80);
  const cardLocator = () =>
    page.locator(SELECTORS.propertyCard).filter({ hasText: key });

  let card = cardLocator().first();
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      await card.waitFor({ state: "visible", timeout: 5000 });
      break;
    } catch {
      await page.evaluate("window.scrollBy(0, 700)");
      await page.waitForTimeout(350);
      card = cardLocator().first();
    }
  }

  if (!(await card.isVisible().catch(() => false))) {
    const shorter = needle.slice(0, 40);
    const fallback = page
      .locator(SELECTORS.propertyCard)
      .filter({ hasText: shorter })
      .first();
    if (await fallback.isVisible().catch(() => false)) {
      card = fallback;
    } else {
      throw new Error(
        `No result card matched hotelName (tried up to 80 and 40 chars). hotelName="${hotelName.slice(0, 100)}"`,
      );
    }
  }

  await card.scrollIntoViewIfNeeded();
  await card.waitFor({ state: "visible", timeout: 30_000 });

  const cta = card
    .locator(SELECTORS.availabilityCta)
    .or(card.getByRole("link", { name: /see availability/i }))
    .or(card.getByRole("button", { name: /see availability/i }))
    .first();

  await cta.evaluate(
    "e => { if (e && e.tagName === 'A') e.removeAttribute('target'); }",
  );

  const context = page.context();
  log.info("clicking See availability (target=_blank cleared for same-tab)");
  await cta.click({ timeout: 25_000 });

  const hotelPage = await waitForHotelDetailPage(context, page, 60_000);

  if (hotelPage !== page) {
    log.info({ url: hotelPage.url() }, "using hotel page opened in a new tab");
    await page.close().catch(() => {});
  }

  try {
    await hotelPage.waitForLoadState("networkidle", { timeout: 25_000 });
  } catch {
    log.debug("networkidle after hotel navigation timed out");
  }

  return hotelPage;
}

export async function waitForResults(page: Page, timeoutMs: number): Promise<void> {
  log.info("waiting for results to render");

  await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs });

  try {
    await page.waitForSelector(SELECTORS.resultsContainer, {
      state: "attached",
      timeout: timeoutMs,
    });
  } catch {
    log.warn("results selector not found within timeout – proceeding with current page state");
  }

  try {
    await page.waitForLoadState("networkidle", { timeout: 15_000 });
  } catch {
    log.debug("networkidle timed out – continuing");
  }
}

export async function scrollToLoadAll(page: Page): Promise<void> {
  log.info("scrolling page to trigger lazy loading");
  const scrollStep = 600;
  const scrollDelay = 400;

  const totalHeight: number = await page.evaluate(
    "document.body.scrollHeight",
  );
  let currentPos = 0;

  while (currentPos < totalHeight) {
    currentPos += scrollStep;
    await page.evaluate(
      "([y]) => window.scrollTo({ top: y, behavior: 'smooth' })",
      [currentPos],
    );
    await page.waitForTimeout(scrollDelay);
  }

  await page.evaluate("window.scrollTo({ top: 0, behavior: 'smooth' })");
  await page.waitForTimeout(500);
}

/**
 * Close date-picker / modals and defocus inputs so `page.content()` and screenshots
 * show the results page without an open calendar overlay.
 */
export async function preparePageForHtmlCapture(page: Page): Promise<void> {
  log.info("preparing page for HTML/screenshot (closing calendar & overlays)");

  await page.evaluate(
    "document.activeElement && document.activeElement.blur && document.activeElement.blur()",
  );

  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(70);
  }

  const cal = page.locator(SELECTORS.calendarPopover).first();
  for (let j = 0; j < 6; j++) {
    const open = await cal.isVisible().catch(() => false);
    if (!open) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
  }

  // Do not click `main` / header on hotel pages — that often hits the gallery and opens the image modal.
  if (/\/(hotel|hotels)\//i.test(page.url())) {
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);
    }
    await page.evaluate("window.scrollTo(0, 0)");
  } else {
    try {
      await page
        .locator(SELECTORS.propertyCard)
        .first()
        .click({ timeout: 4000, force: true });
    } catch {
      await page.mouse.click(480, 420);
    }
  }
  await page.waitForTimeout(350);
}
