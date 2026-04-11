import { chromium, type Browser, type BrowserContext } from "playwright";
import { config } from "../config/env";
import { randomUserAgent } from "./user-agents";
import { logger } from "../utils/logger";

let browserInstance: Browser | null = null;

export async function getBrowser(): Promise<Browser> {
  if (browserInstance?.isConnected()) return browserInstance;

  logger.info(
    { headless: config.headless, slowMo: config.debug ? config.slowMo || 50 : 0 },
    "launching chromium",
  );

  browserInstance = await chromium.launch({
    headless: config.headless,
    slowMo: config.debug ? config.slowMo || 50 : 0,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
    ],
    ...(config.proxyServer && {
      proxy: {
        server: config.proxyServer,
        username: config.proxyUsername,
        password: config.proxyPassword,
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
