// Exponential backoff with jitter for transient (429 / 5xx / network) failures.
import { log } from './logger.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isTransient(err) {
  const s = err?.status ?? err?.statusCode;
  if (s === 429) return true;
  if (typeof s === 'number' && s >= 500) return true;
  const code = err?.code;
  return ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_SOCKET'].includes(code);
}

export async function withRetry(fn, { attempts = 4, baseMs = 1000, label = 'op' } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1 || !isTransient(err)) throw err;
      const backoff = baseMs * 2 ** i;
      const jitter = Math.floor(backoff * 0.25 * ((Date.now() % 1000) / 1000));
      const wait = backoff + jitter;
      log.warn('retrying', { label, attempt: i + 1, waitMs: wait, status: err?.status });
      await sleep(wait);
    }
  }
  throw lastErr;
}

// fetch wrapper that throws with .status on non-2xx and is retry-aware.
export async function httpJson(url, opts = {}, retryOpts = {}) {
  return withRetry(async () => {
    const res = await fetch(url, opts);
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${url}`);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }, retryOpts);
}
