import type { BrowserContext, Locator, Page } from "playwright";
import { SELECTORS } from "../config/selectors";
import { childLogger } from "../utils/logger";
import { aggregateOccupancies, type SearchJob } from "../types/job";

const log = childLogger({ component: "actions" });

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

  await clickCalendarDate(page, checkIn);
  await page.waitForTimeout(300);
  await clickCalendarDate(page, checkOut);
  await page.waitForTimeout(300);
}

async function clickCalendarDate(page: Page, date: string): Promise<void> {
  const selector = SELECTORS.calendarDay(date);
  const cell = page.locator(selector).first();

  for (let scrollAttempt = 0; scrollAttempt < 6; scrollAttempt++) {
    try {
      await cell.waitFor({ state: "visible", timeout: 2000 });
      await cell.click();
      return;
    } catch {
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
    }
  }

  log.warn({ date }, "could not find calendar date – falling back to keyboard");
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

  if (children > 0) {
    const viaRange = await setChildrenCountViaRange(page, children);
    if (!viaRange) {
      const currentChildren = await getCurrentChildrenCount(page);
      const clicksNeeded = Math.max(0, children - currentChildren);
      if (clicksNeeded > 0) {
        await clickChildrenIncreaseTimes(page, root, clicksNeeded);
      }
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
