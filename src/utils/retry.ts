import { childLogger } from "./logger";

export interface RetryOptions {
  maxRetries: number;
  label?: string;
}

/**
 * Retry an async operation up to `maxRetries` additional times.
 * The first attempt is not counted as a retry.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions,
): Promise<T> {
  const log = childLogger({ component: "retry", label: opts.label });
  let lastError: unknown;

  for (let attempt = 1; attempt <= opts.maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const remaining = opts.maxRetries + 1 - attempt;
      if (remaining > 0) {
        const backoff = attempt * 1000;
        log.warn(
          { attempt, remaining, backoffMs: backoff, err },
          "attempt failed – retrying",
        );
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  throw lastError;
}
