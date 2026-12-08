// Hardened HTTP client for slop-deps registry probes
// Features: bounded concurrency (<=8), stable User-Agent, exponential backoff
// on 429/5xx, Retry-After compliance, request timeouts, and wall-time caps.

import { VERSION } from '../version.js';

export const USER_AGENT = `slop-deps/${VERSION}`;

const MAX_CONCURRENCY = 8;
let activeRequests = 0;
const queue = [];

function acquireSlot() {
  if (activeRequests < MAX_CONCURRENCY) {
    activeRequests++;
    return Promise.resolve();
  }
  return new Promise(resolve => {
    queue.push(resolve);
  });
}

function releaseSlot() {
  activeRequests--;
  if (queue.length > 0) {
    activeRequests++;
    const next = queue.shift();
    next();
  }
}

// Release the socket of a response we are not going to read. With undici an
// unconsumed body keeps the connection occupied until GC, which stalls a scan
// that probes hundreds of 404s or rides out a 429 storm.
export function discardBody(res) {
  try {
    res?.body?.cancel?.()?.catch?.(() => {});
  } catch {
    // body already consumed, locked or cancelled
  }
}

export async function fetchWithRetry(
  url,
  options = {},
  { maxRetries = 2, timeoutMs = 6000, maxWallTimeMs = 15000, initialDelayMs = 100 } = {}
) {
  const startTime = Date.now();
  await acquireSlot();

  try {
    const headers = {
      'User-Agent': USER_AGENT,
      ...(options.headers || {})
    };

    let attempt = 0;
    while (true) {
      attempt++;
      const timeRemaining = maxWallTimeMs - (Date.now() - startTime);
      if (timeRemaining <= 0) {
        const timeoutErr = new Error(`Total wall time exceeded (${maxWallTimeMs}ms) for ${url}`);
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }

      const controller = new AbortController();
      const currentTimeout = Math.min(timeoutMs, timeRemaining);
      const timer = setTimeout(() => controller.abort(), currentTimeout);

      try {
        const response = await fetch(url, {
          ...options,
          headers,
          signal: controller.signal
        });
        clearTimeout(timer);

        const status = response.status;
        const isRetryable = status === 429 || (status >= 500 && status <= 504);

        if (isRetryable && attempt <= maxRetries) {
          discardBody(response);
          let delayMs = initialDelayMs * Math.pow(2, attempt - 1);
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter) {
            const parsed = parseInt(retryAfter, 10);
            if (!isNaN(parsed) && parsed > 0) {
              delayMs = Math.min(parsed * 1000, 3000); // cap to 3s for responsiveness
            } else {
              // Retry-After may also be an HTTP-date (#36)
              const when = new Date(retryAfter).getTime();
              if (!isNaN(when)) {
                delayMs = Math.min(Math.max(0, when - Date.now()), 3000);
              }
            }
          }
          await new Promise(r => setTimeout(r, delayMs));
          continue;
        }

        return response;
      } catch (err) {
        clearTimeout(timer);
        const isAbort = err.name === 'AbortError';
        const isConnErr = err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'UND_ERR_CONNECT_TIMEOUT';

        if ((isAbort || isConnErr) && attempt <= maxRetries) {
          const delayMs = initialDelayMs * Math.pow(2, attempt - 1);
          await new Promise(r => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }
  } finally {
    releaseSlot();
  }
}
