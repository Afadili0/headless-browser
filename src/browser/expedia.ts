import type { BrowserContext, Locator, Page } from "playwright";
import {
  aggregateOccupancies,
  type RoomOccupancy,
  type SearchJob,
} from "../types/job";
import { childLogger } from "../utils/logger";
import {
  type GmailMessagePart,
  type GmailOtpConfig,
  flattenGmailPayload,
  getGmailAccessToken,
} from "../utils/gmailOtp";

const log = childLogger({ component: "expedia" });

/** Same Gmail OAuth + OTP timing as Booking; optional cookie injection for testing. */
export type ExpediaEmailOtpConfig = GmailOtpConfig & {
  /** If set, `EG_SESSIONTOKEN` is added before navigation (skips OTP when session validates). */
  sessionTokenCookie?: string;
};

function extractOtpFromText(text: string): string | null {
  const digitFirst = [
    /secure code is\s*(\d{6})\b/i,
    /(?:verification|one[-\s]?time)\s+code\s+is\s*(\d{6})/i,
    /(?:code|otp)\s+is\s*(\d{6})/i,
    /\b(\d{6})\b/,
  ];
  for (const re of digitFirst) {
    const m = text.match(re);
    if (m?.[1]) return m[1];
  }
  const upper = text.toUpperCase();
  const patterns = [
    /(?:CODE|OTP|VERIFICATION CODE|YOUR CODE IS)[^A-Z0-9]{0,25}([A-Z0-9]{6})\b/i,
    /\b([A-Z0-9]{6})\b(?:\s|$)[^\n]{0,40}(?:EXPEDIA|VERIFY|SIGN)/i,
  ];
  for (const re of patterns) {
    const m = upper.match(re);
    if (m?.[1]) return m[1];
  }
  const line = upper.match(/^\s*([A-Z0-9]{6})\s*$/m);
  return line?.[1] ?? null;
}

function extractOtpFromSubject(subject: string): string | null {
  const digits = subject.match(/\b(\d{6})\b/);
  if (digits?.[1]) return digits[1];
  const s = subject.toUpperCase();
  const m = s.match(/\b([A-Z0-9]{6})\b/);
  return m?.[1] ?? null;
}

async function pollExpediaOtpFromGmail(
  cfg: GmailOtpConfig,
  requestedAtMs: number,
): Promise<string> {
  const startedAt = Date.now();
  const accessToken = await getGmailAccessToken(cfg);
  const user = cfg.gmailUser?.trim() || "me";
  const sender = cfg.senderFilter?.trim() || "expedia";
  while (Date.now() - startedAt < cfg.otpTimeoutMs) {
    const afterSec = Math.max(0, Math.floor((requestedAtMs - 60_000) / 1000));
    const queries = [
      `from:${sender} after:${afterSec}`,
      `(expedia OR vrbo) (code OR otp OR verification OR sign) after:${afterSec}`,
    ];
    let newestMatch: { code: string; internalDate: number } | null = null;
    for (const q of queries) {
      const listUrl = new URL(
        `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(user)}/messages`,
      );
      listUrl.searchParams.set("maxResults", "20");
      listUrl.searchParams.set("q", q);
      listUrl.searchParams.set("includeSpamTrash", "true");
      const listRes = await fetch(listUrl.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!listRes.ok) continue;
      const listJson = (await listRes.json()) as {
        messages?: Array<{ id: string }>;
      };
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
        if (!Number.isNaN(internalDate) && internalDate < requestedAtMs - 30_000) {
          continue;
        }
        const subject =
          msgJson.payload?.headers
            ?.find((h) => h.name?.toLowerCase() === "subject")
            ?.value?.toLowerCase() ?? "";
        if (!/expedia|vrbo|code|otp|verify|sign|secure/i.test(subject)) {
          continue;
        }
        const subOtp = extractOtpFromSubject(subject);
        if (subOtp && /^(\d{6}|[A-Z0-9]{6})$/i.test(subOtp)) {
          if (!newestMatch || internalDate > newestMatch.internalDate) {
            newestMatch = {
              code: /^\d{6}$/.test(subOtp) ? subOtp : subOtp.toUpperCase(),
              internalDate,
            };
          }
          continue;
        }
        const bodyText =
          `${msgJson.snippet ?? ""}\n${flattenGmailPayload(msgJson.payload)}`.trim();
        if (!/expedia|verification|verify|sign in|secure code|one.?time/i.test(bodyText)) {
          continue;
        }
        const otp = extractOtpFromText(bodyText);
        if (otp && (!newestMatch || internalDate > newestMatch.internalDate)) {
          newestMatch = { code: otp, internalDate };
        }
      }
    }
    if (newestMatch) return newestMatch.code;
    await new Promise((r) => setTimeout(r, cfg.otpPollMs));
  }
  throw new Error("Timed out waiting for Expedia OTP email");
}

export async function hasExpediaSessionCookie(page: Page): Promise<boolean> {
  const cookies = await page.context().cookies();
  const c = cookies.find((x) => x.name === "EG_SESSIONTOKEN");
  return Boolean(
    c &&
      c.value.length > 20 &&
      (!c.expires || c.expires > Date.now() / 1000),
  );
}

/**
 * Whether the user appears signed in — **UI only**.
 * `EG_SESSIONTOKEN` often remains after logout, so it must not drive this check.
 */
export async function isLoggedInOnExpedia(page: Page): Promise<boolean> {
  const header = page.locator("header").first();
  const signInChecks = [
    header.getByRole("link", { name: /sign in/i }).first(),
    header.getByRole("button", { name: /sign in/i }).first(),
    header.locator('a[href*="sign-in"], a[href*="signin"], a[data-stid*="sign-in"]').first(),
    page.getByRole("link", { name: /sign in/i }).first(),
  ];
  for (const loc of signInChecks) {
    if (await loc.isVisible().catch(() => false)) return false;
  }

  const accountChecks = [
    header.getByRole("button", { name: /account/i }).first(),
    header.locator("[aria-label*='Account' i]").first(),
    header.locator('[data-stid*="account"]').first(),
    header
      .locator(
        'a[href*="account"]:not([href*="sign-in"]):not([href*="signin"])',
      )
      .first(),
  ];
  for (const loc of accountChecks) {
    if (await loc.isVisible().catch(() => false)) return true;
  }
  return false;
}

async function openExpediaSignIn(page: Page, baseUrl: string): Promise<void> {
  const origin = new URL(baseUrl).origin;
  if (/\/login|\/signin/i.test(page.url())) {
    return;
  }
  if (await page.locator("#loginFormEmailInput").isVisible().catch(() => false)) {
    return;
  }

  const context = page.context();
  const menuBtn = page.locator('button[data-testid="header-menu-button"]');
  if (await menuBtn.isVisible().catch(() => false)) {
    await menuBtn.click({ timeout: 10_000 });
    await page.waitForTimeout(600);
  }

  const signInToLogin = page
    .locator('a[href*="/user/signin"], a[href*="/login"]')
    .filter({ hasText: /sign in/i });
  if (await signInToLogin.first().isVisible().catch(() => false)) {
    await signInToLogin.first().click({ timeout: 15_000 });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(800);
  } else {
    await page
      .locator('header a[href*="sign-in"], header a[href*="signin"]')
      .first()
      .click({ timeout: 8000 })
      .catch(() => {});
    await page.waitForTimeout(500);
  }

  if (!(await page.locator("#loginFormEmailInput").isVisible().catch(() => false))) {
    await page.goto(`${origin}/login`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await page.waitForTimeout(600);
  }

  const maybePopup = await context
    .waitForEvent("page", { timeout: 3000 })
    .catch(() => null);
  if (maybePopup) {
    await maybePopup.waitForLoadState("domcontentloaded");
    if (
      await maybePopup.locator("#loginFormEmailInput").isVisible().catch(() => false)
    ) {
      await maybePopup.bringToFront();
      return;
    }
    await maybePopup.close().catch(() => {});
  }
}

async function clickExpediaEmailContinue(target: Page): Promise<void> {
  const continueBtn = target.getByRole("button", { name: /continue/i }).first();
  if (await continueBtn.isVisible().catch(() => false)) {
    await continueBtn.click({ timeout: 20_000 });
  } else {
    const inForm = target.locator('form[name="initialAuthForm"] button').first();
    if (await inForm.isVisible().catch(() => false)) {
      await inForm.click({ timeout: 20_000 });
    } else {
      await target
        .locator(
          'button.uitk-button-primary:has-text("Continue"), button[type="submit"], button:has-text("Continue")',
        )
        .first()
        .click({ timeout: 20_000 });
    }
  }
  await target.waitForLoadState("domcontentloaded");
  await target.waitForTimeout(600);
  await Promise.race([
    target.locator('form[name="authenticate-by-otp"]').waitFor({
      state: "attached",
      timeout: 45_000,
    }),
    target.waitForURL(/\/login|\/signin|\/user\/|authenticate|confirm/i, {
      timeout: 45_000,
    }),
    target.getByRole("heading", { name: /confirm your email/i }).waitFor({
      state: "visible",
      timeout: 45_000,
    }),
  ]).catch(() => {});
}

/** Page that shows the OTP step (same tab or new tab opened after Continue). */
async function resolvePageWithOtpForm(context: BrowserContext): Promise<Page | null> {
  for (const p of context.pages()) {
    const n = await p.locator('form[name="authenticate-by-otp"]').count();
    if (n > 0) return p;
    const h = await p.getByRole("heading", { name: /confirm your email/i }).count();
    if (h > 0) return p;
  }
  return null;
}

async function fillExpediaOtpFields(target: Page, otp: string): Promise<void> {
  const otpForm = target.locator('form[name="authenticate-by-otp"]');
  await otpForm.waitFor({ state: "visible", timeout: 35_000 });

  const perCharInputs = otpForm.locator(
    'input[maxlength="1"]:not([type="checkbox"]), input[inputmode="numeric"][maxlength="1"]',
  );
  const perCharCount = await perCharInputs.count();
  if (perCharCount >= 6) {
    for (let i = 0; i < Math.min(otp.length, perCharCount); i++) {
      await perCharInputs.nth(i).fill(otp[i] ?? "");
    }
    return;
  }

  const byPlaceholder = target.getByPlaceholder(/6-digit|digit|code/i).first();
  if (await byPlaceholder.isVisible().catch(() => false)) {
    await byPlaceholder.fill(otp);
    return;
  }

  const codeField = otpForm
    .locator(
      'input:not([type="checkbox"]):not([type="hidden"]):not([type="submit"]):not([type="button"])',
    )
    .first();
  await codeField.waitFor({ state: "visible", timeout: 35_000 });
  await codeField.scrollIntoViewIfNeeded();
  await codeField.fill(otp);
}

function cookieDomainForExpediaBaseUrl(baseUrl: string): string {
  const host = new URL(baseUrl).hostname;
  if (host.endsWith("expedia.net")) return ".expedia.net";
  if (host.endsWith("expedia.com")) return ".expedia.com";
  const parts = host.split(".");
  return parts.length >= 2 ? `.${parts.slice(-2).join(".")}` : host;
}

export async function loginExpediaWithEmailOtp(
  page: Page,
  cfg: ExpediaEmailOtpConfig,
  baseUrl: string,
): Promise<void> {
  log.info("ensuring Expedia login session");
  await page.waitForTimeout(500);

  if (cfg.sessionTokenCookie?.trim()) {
    const cookieDomain = cookieDomainForExpediaBaseUrl(baseUrl);
    await page.context().addCookies([
      {
        name: "EG_SESSIONTOKEN",
        value: cfg.sessionTokenCookie.trim(),
        domain: cookieDomain,
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1500);
    if (await isLoggedInOnExpedia(page)) {
      log.info("Expedia session token accepted (signed-in UI); skipping OTP");
      return;
    }
    log.warn("session token cookie did not show signed-in UI; continuing with OTP flow");
  }

  if (await isLoggedInOnExpedia(page)) {
    log.info("existing signed-in Expedia session (UI); skipping login");
    return;
  }

  await openExpediaSignIn(page, baseUrl);
  let target = page;
  const pages = page.context().pages();
  for (const p of pages) {
    if (
      await p.locator("#loginFormEmailInput").isVisible().catch(() => false) ||
      (await p.locator('input[type="email"]').first().isVisible().catch(() => false))
    ) {
      target = p;
      await p.bringToFront();
      break;
    }
  }

  const emailInput = target
    .locator(
      '#loginFormEmailInput, input[inputmode="email"], input[type="email"], input[name="email"], input[autocomplete="email"]',
    )
    .first();
  await emailInput.waitFor({ state: "visible", timeout: 30_000 });
  await emailInput.fill(cfg.email);
  await clickExpediaEmailContinue(target);

  const otpRequestedAt = Date.now();
  const otp = await pollExpediaOtpFromGmail(cfg, otpRequestedAt);
  log.info("received Expedia OTP from Gmail");

  let otpPage: Page | null = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    otpPage = await resolvePageWithOtpForm(page.context());
    if (otpPage) break;
    await page.waitForTimeout(500);
  }
  otpPage = otpPage ?? target;
  await otpPage.bringToFront();
  await fillExpediaOtpFields(otpPage, otp);

  const otpFormOnPage = otpPage.locator('form[name="authenticate-by-otp"]');
  await otpFormOnPage
    .getByRole("button", { name: /continue/i })
    .first()
    .click({ timeout: 15_000 })
    .catch(async () => {
      await otpPage
        .locator(
          'form[name="authenticate-by-otp"] button[type="submit"], button:has-text("Continue")',
        )
        .first()
        .click({ timeout: 15_000 })
        .catch(() => {});
    });

  await target.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(2000);

  if (target !== page) {
    await target.close().catch(() => {});
  }
  await page.bringToFront();
  try {
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  } catch {
    // ignore ERR_ABORTED
  }
  await page.waitForTimeout(1200);

  let uiOk = await isLoggedInOnExpedia(page);
  for (let i = 0; i < 20 && !uiOk; i++) {
    await page.waitForTimeout(1000);
    uiOk = await isLoggedInOnExpedia(page);
  }
  if (!uiOk) {
    throw new Error(
      "Expedia OTP submitted but signed-in UI not detected (header Account / Sign in)",
    );
  }
  log.info(
    {
      egSessionToken: (await hasExpediaSessionCookie(page)) ? "present" : "absent",
    },
    "Expedia session authenticated (UI verified)",
  );
}

/**
 * Expedia shopping URLs encode each room as rmN using colons, e.g. rm1=a2:c3 (2 adults + one child age 3).
 * Multiple children: rm1=a2:c3:c4. Adults-only is rm1=a2.
 * Underscore forms like a2_c3_c4 are normalized poorly and can drop extra children.
 */
export function buildExpediaRmManifest(room: RoomOccupancy): string {
  let s = `a${room.adults}`;
  for (const age of room.children) {
    s += `:c${age}`;
  }
  return s;
}

function buildExpediaSearchUrl(baseUrl: string, job: SearchJob): string {
  const occ = aggregateOccupancies(job);
  const url = new URL("/Hotel-Search", baseUrl);
  url.searchParams.set("destination", job.hotelName);
  url.searchParams.set("startDate", job.checkIn);
  url.searchParams.set("endDate", job.checkOut);
  url.searchParams.set("adults", String(occ.adults));
  url.searchParams.set("children", String(occ.children));
  url.searchParams.set("rooms", String(occ.rooms));
  if (occ.childAges.length > 0) {
    url.searchParams.set("childAges", occ.childAges.join(","));
  }
  for (let i = 0; i < job.occupancies.length; i++) {
    url.searchParams.set(`rm${i + 1}`, buildExpediaRmManifest(job.occupancies[i]));
  }
  return url.toString();
}

/**
 * After opening Hotel-Information, the URL may still carry rm1=a2 from a session without children.
 * Merge job occupancy into query params and reload so the header shows the correct traveller count.
 */
export async function syncExpediaHotelDetailOccupancy(
  page: Page,
  job: SearchJob,
): Promise<void> {
  try {
    let url: URL;
    try {
      url = new URL(page.url());
    } catch {
      return;
    }
    if (!/Hotel-Information/i.test(url.pathname)) return;

    const agg = aggregateOccupancies(job);
    url.searchParams.set("adults", String(agg.adults));
    url.searchParams.set("children", String(agg.children));
    if (agg.childAges.length > 0) {
      url.searchParams.set("childAges", agg.childAges.join(","));
    } else {
      url.searchParams.delete("childAges");
    }
    for (let i = 0; i < job.occupancies.length; i++) {
      url.searchParams.set(
        `rm${i + 1}`,
        buildExpediaRmManifest(job.occupancies[i]),
      );
    }

    const next = url.toString();
    if (next === page.url()) return;

    log.info(
      {
        rm1: url.searchParams.get("rm1"),
        childAges: url.searchParams.get("childAges"),
      },
      "expedia: syncing occupancy on hotel detail URL",
    );
    await page.goto(next, { waitUntil: "domcontentloaded", timeout: 30_000 });
  } catch (err) {
    log.warn({ err }, "expedia: could not sync occupancy on hotel detail URL");
  }
}

export async function runExpediaSearchResultsStep(
  page: Page,
  job: SearchJob,
  targetUrl: string,
  timeoutMs: number,
): Promise<void> {
  const searchUrl = buildExpediaSearchUrl(targetUrl, job);
  log.info({ searchUrl }, "expedia step 2: opening search results url");
  await page.goto(searchUrl, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });

  try {
    await page.waitForSelector(
      '[data-stid*="property-listing"], [data-stid*="open-hotel-information"], [data-stid="results"], section[data-stid*="section-results"]',
      {
        state: "attached",
        timeout: timeoutMs,
      },
    );
  } catch {
    log.warn(
      "expedia results container selector not found within timeout; proceeding with current page state",
    );
  }

  // Close cookie banner when present to avoid masking captured content.
  for (const label of ["Accept", "Accept all", "I Accept"]) {
    await page
      .getByRole("button", { name: new RegExp(`^${label}$`, "i") })
      .first()
      .click({ timeout: 1000 })
      .catch(() => {});
  }

  await page.waitForTimeout(1200);
}

function isExpediaHotelDetailUrl(url: string): boolean {
  return /expedia\./i.test(url) && /Hotel-Information|\/h\d+\./i.test(url);
}

function normalizeForMatch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function expediaNeedlesFromHotelName(hotelName: string): string[] {
  const norm = normalizeForMatch(hotelName);
  const tokens = norm.split(/\s+/).filter((t) => t.length >= 3);
  const keyPhrases = [
    tokens.slice(0, 4).join(" "),
    tokens.slice(0, 3).join(" "),
    tokens.filter((t) => !["hotel", "ocean", "view", "casablanca"].includes(t)).slice(0, 3).join(" "),
  ].filter(Boolean);
  const uniq = Array.from(new Set(keyPhrases.map((s) => s.trim()).filter((s) => s.length >= 5)));
  return uniq.length > 0 ? uniq : [norm];
}

function expediaSlugNeedlesFromHotelName(hotelName: string): string[] {
  const norm = normalizeForMatch(hotelName);
  const tokens = norm.split(/\s+/).filter((t) => t.length >= 3);
  const compact = tokens.join("-");
  const focused = tokens
    .filter((t) => !["hotel", "ocean", "view", "casablanca"].includes(t))
    .join("-");
  const pairs: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    pairs.push(`${tokens[i]}-${tokens[i + 1]}`);
  }
  const uniq = Array.from(
    new Set([compact, focused, ...pairs].filter((s) => s.length >= 5)),
  );
  return uniq;
}

export async function openExpediaHotelDetailFromResults(
  page: Page,
  hotelName: string,
  timeoutMs: number,
): Promise<Page> {
  const context = page.context();
  const needles = expediaNeedlesFromHotelName(hotelName);
  const slugNeedles = expediaSlugNeedlesFromHotelName(hotelName);
  if (needles.length === 0) throw new Error("hotelName is empty");

  const cardSelector =
    '[data-stid*="property-listing"], section[data-stid*="property-card"], article, li[data-stid*="property"]';
  const cards = page.locator(cardSelector);
  await cards.first().waitFor({ state: "attached", timeout: timeoutMs });
  const detailLinkSelector =
    'a[data-stid*="open-hotel-information"], a[data-stid*="property-listing"], a[href*="Hotel-Information"], a[href*="/h"]';

  // Prefer direct matching on hotel detail link href/text.
  let selectedLink: Locator | null = null;
  const links = page.locator(detailLinkSelector);
  const linkCount = await links.count();
  for (let i = 0; i < linkCount; i++) {
    const link = links.nth(i);
    const href = await link.getAttribute("href").catch(() => null);
    const hrefNorm = normalizeForMatch(href ?? "").replace(/\s+/g, "-");
    const textNorm = normalizeForMatch(await link.innerText().catch(() => ""));
    const hrefMatches = slugNeedles.some((needle) => hrefNorm.includes(needle));
    const textMatches = needles.some((needle) => textNorm.includes(needle));
    if (hrefMatches || textMatches) {
      selectedLink = link;
      break;
    }
  }

  if (!selectedLink) {
    // Fallback: match by card text, then click first detail link inside.
    let matchedCard: Locator | null = null;
    const n = await cards.count();
    for (let i = 0; i < n; i++) {
      const card = cards.nth(i);
      const raw = await card.innerText().catch(() => "");
      const normalized = normalizeForMatch(raw);
      if (needles.some((needle) => normalized.includes(needle))) {
        matchedCard = card;
        break;
      }
    }

    if (!matchedCard) {
      throw new Error(
        `No Expedia result card matched hotelName. triedText=${JSON.stringify(needles)} triedHref=${JSON.stringify(slugNeedles)}`,
      );
    }

    selectedLink = matchedCard.locator(detailLinkSelector).first();
  }

  await selectedLink.scrollIntoViewIfNeeded();
  await selectedLink.waitFor({ state: "visible", timeout: timeoutMs });

  const existingPages = new Set(context.pages());
  await selectedLink.click({ timeout: 20_000, force: true });
  await page.waitForTimeout(1200);

  for (const p of context.pages()) {
    if (!existingPages.has(p)) {
      await p.waitForLoadState("domcontentloaded");
      return p;
    }
  }

  if (isExpediaHotelDetailUrl(page.url())) {
    return page;
  }

  const maybeNewPage = await context
    .waitForEvent("page", { timeout: 6000 })
    .catch(() => null);
  if (maybeNewPage) {
    await maybeNewPage.waitForLoadState("domcontentloaded");
    return maybeNewPage;
  }

  throw new Error("Could not open Expedia hotel detail page from search results");
}

export async function prepareExpediaPageForCapture(page: Page): Promise<void> {
  const oneTrustSelectors = [
    "#onetrust-accept-btn-handler",
    "#onetrust-reject-all-handler",
    "#onetrust-pc-btn-handler",
    "#onetrust-close-btn-container button",
    "button[id*='onetrust-']",
  ];
  for (const sel of oneTrustSelectors) {
    await page
      .locator(sel)
      .first()
      .click({ timeout: 900 })
      .catch(() => {});
  }

  await page
    .evaluate(() => {
      const banners = [
        "#onetrust-banner-sdk",
        "#onetrust-consent-sdk",
        "[aria-label='Cookie banner']",
        "[id*='onetrust'][class*='banner']",
        "[id*='didomi']",
        "[class*='didomi']",
        "[id*='consent']",
        "[class*='consent']",
      ];
      for (const sel of banners) {
        document.querySelectorAll(sel).forEach((n) => n.remove());
      }

      // Remove persistent fixed bottom bars that survive framework hydration.
      const fixed = Array.from(
        document.querySelectorAll("body *"),
      ) as HTMLElement[];
      for (const el of fixed) {
        const style = window.getComputedStyle(el);
        if (style.position !== "fixed") continue;
        const bottom = parseFloat(style.bottom || "9999");
        const h = parseFloat(style.height || "0");
        const z = parseFloat(style.zIndex || "0");
        const text = (el.textContent || "").toLowerCase();
        const looksLikeCookie =
          /cookie|privacy|consent|partners|accept|reject/i.test(text);
        if ((bottom <= 10 && h >= 40 && z >= 10) || looksLikeCookie) {
          el.remove();
        }
      }

      document.body.style.overflow = "auto";
    })
    .catch(() => {});

  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
  }
  await page.waitForTimeout(300);
}

export async function scrollExpediaPageForCapture(page: Page): Promise<void> {
  // Progressive scroll to trigger lazy-loaded sections before capture.
  for (let i = 0; i < 18; i++) {
    await page.mouse.wheel(0, 1800);
    await page.waitForTimeout(320);
  }

  // Nudge once more with End for pages that load content near footer.
  await page.keyboard.press("End").catch(() => {});
  await page.waitForTimeout(700);

  // Return to top so the static snapshot starts from a stable head state.
  await page.keyboard.press("Home").catch(() => {});
  await page.waitForTimeout(450);
}

export async function waitForExpediaPageStable(page: Page): Promise<void> {
  // Wait for late network/render tasks when possible.
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});

  // If skeleton loaders are still present, give them a short chance to resolve.
  const skeletonSel =
    "[class*='skeleton'], [data-stid*='skeleton'], [aria-busy='true']";
  for (let i = 0; i < 8; i++) {
    const remaining = await page.locator(skeletonSel).count().catch(() => 0);
    if (remaining === 0) break;
    await page.waitForTimeout(400);
  }

  await page.waitForTimeout(400);
}

export async function getExpediaStaticHtml(page: Page): Promise<string> {
  const liveUrl = page.url();
  const html = await page.evaluate((baseUrl) => {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;

    const dropSelectors = [
      "script",
      "noscript",
      "iframe",
      "#onetrust-banner-sdk",
      "#onetrust-consent-sdk",
      "[aria-label='Cookie banner']",
      "[id*='onetrust']",
      "[id*='didomi']",
      "[class*='didomi']",
    ];
    for (const sel of dropSelectors) {
      const nodes = clone.querySelectorAll(sel);
      for (let i = 0; i < nodes.length; i++) {
        nodes[i].remove();
      }
    }

    // Remove inline event handlers to keep snapshot static.
    const allEls = clone.querySelectorAll("*");
    for (let i = 0; i < allEls.length; i++) {
      const el = allEls[i];
      const attrs = Array.from(el.attributes);
      for (const attr of attrs) {
        if (attr.name.toLowerCase().startsWith("on")) {
          el.removeAttribute(attr.name);
        }
      }
    }

    // Expedia room actions are often JS-only buttons. Convert to links so
    // saved static HTML still navigates when clicked.
    const buttonLikeAction = /reserve|book|select room/i;
    const canonical =
      clone.querySelector("link[rel='canonical']")?.getAttribute("href") ??
      null;
    let fallbackUrl = baseUrl;
    if (canonical) {
      try {
        fallbackUrl = new URL(canonical, baseUrl).toString();
      } catch {
        fallbackUrl = baseUrl;
      }
    }

    const buttons = clone.querySelectorAll("button");
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      const text = (btn.textContent || "").trim();
      if (!buttonLikeAction.test(text)) continue;

      const container = btn.closest(
        "section, article, li, div[data-stid*='room'], div[data-stid*='card']",
      );
      const candidateHref: string | null =
        container
          ?.querySelector(
            "a[href*='selectedRoomType'], a[href*='selectedRatePlan'], a[href*='Hotel-Information'], a[href*='/h']",
          )
          ?.getAttribute("href") ??
        btn.closest("a")?.getAttribute("href") ??
        null;
      let targetHref = fallbackUrl;
      if (candidateHref) {
        try {
          targetHref = new URL(candidateHref, baseUrl).toString();
        } catch {
          targetHref = fallbackUrl;
        }
      }

      const link = document.createElement("a");
      link.href = targetHref;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = btn.className;
      link.textContent = text;
      btn.replaceWith(link);
    }

    const docType = "<!doctype html>";
    return `${docType}\n${clone.outerHTML}`;
  }, liveUrl);

  return html;
}

