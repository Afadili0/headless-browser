import { chromium, type Browser, type BrowserContext } from "playwright";
import { randomUserAgent } from "./user-agents";
import { logger } from "../utils/logger";

let browserInstance: Browser | null = null;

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

export async function getBrowser(): Promise<Browser> {
  if (browserInstance?.isConnected()) return browserInstance;

  const headless = mustBool("HEADLESS");
  const debug = mustBool("DEBUG");
  const slowMo = mustInt("SLOW_MO");
  const effectiveSlowMo = debug ? slowMo : 0;

  const proxyServer = process.env.PROXY_SERVER?.trim();

  logger.info(
    { headless, slowMo: effectiveSlowMo },
    "launching chromium",
  );

  browserInstance = await chromium.launch({
    headless,
    slowMo: effectiveSlowMo,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
    ],
    ...(proxyServer && {
      proxy: {
        server: proxyServer,
        username: process.env.PROXY_USERNAME?.trim() || undefined,
        password: process.env.PROXY_PASSWORD?.trim() || undefined,
      },
    }),
  });

  browserInstance.on("disconnected", () => {
    logger.warn("browser disconnected");
    browserInstance = null;
  });

  return browserInstance;
}

export async function createContext(): Promise<BrowserContext> {
  const browser = await getBrowser();

  const context = await browser.newContext({
    userAgent: randomUserAgent(),
    viewport: { width: 1920, height: 1080 },
    locale: "en-US",
    timezoneId: "America/New_York",
    geolocation: undefined,
    permissions: [],
    javaScriptEnabled: true,
    ignoreHTTPSErrors: true,
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  return context;
}

export async function closeBrowser(): Promise<void> {
  if (browserInstance) {
    await browserInstance.close();
    browserInstance = null;
    logger.info("browser closed");
  }
}
