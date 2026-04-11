function envBool(key: string, fallback: boolean): boolean {
  const v = process.env[key];
  if (v === undefined) return fallback;
  return v === "1" || v.toLowerCase() === "true";
}

function envInt(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined) return fallback;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? fallback : n;
}

export const config = {
  port: envInt("PORT", 3000),
  host: process.env.HOST ?? "0.0.0.0",

  headless: envBool("HEADLESS", true),
  debug: envBool("DEBUG", false),
  slowMo: envInt("SLOW_MO", 0),

  jobTimeoutMs: envInt("JOB_TIMEOUT_MS", 60_000),
  maxRetries: envInt("MAX_RETRIES", 2),
  stabilizationMs: envInt("STABILIZATION_MS", 3000),

  /** Default age for each child when Booking.com requires “years old” (matches their dropdown). */
  childAgeYears: envInt("CHILD_AGE_YEARS", 12),

  screenshotDir: process.env.SCREENSHOT_DIR ?? "screenshots",

  proxyServer: process.env.PROXY_SERVER,
  proxyUsername: process.env.PROXY_USERNAME,
  proxyPassword: process.env.PROXY_PASSWORD,

  targetUrl: process.env.TARGET_URL ?? "https://www.booking.com",
} as const;
