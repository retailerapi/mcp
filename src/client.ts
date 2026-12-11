// Thin HTTP client over https://api.retailerapi.com/v1.
//
// Maps every non-2xx status into a typed `RetailerApiError` so tool handlers
// can produce stable, model-friendly error messages (401 → "API key invalid",
// 429 → "Rate limited, retry in N", etc.).

import { PKG_NAME, PKG_VERSION } from './version.js';

const DEFAULT_BASE_URL = 'https://api.retailerapi.com/v1';
const KEY_DOC_URL = 'https://app.retailerapi.com/app/keys';
const USER_AGENT = `${PKG_NAME.replace('@', '').replace('/', '-')}/${PKG_VERSION}`;
/**
 * Whole-request deadline: response headers AND the full body. The API's routes
 * run to a 60-second budget (a Walmart force_refresh routinely takes 45-55 s),
 * so the default leaves room for that plus the network on both ends.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 75_000;
/** setTimeout's ceiling; Node turns anything larger into 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The request never produced a usable HTTP answer: the deadline ran out, or
 * the connection failed before the body was read.
 *
 * Deliberately carries NOTHING from the underlying exception: no message, no
 * cause, no URL, no header. A transport error can quote the request it failed
 * on, and that request carries the Authorization header. Two fixed codes, two
 * fixed messages, plus the endpoint path the caller already knows.
 *
 * Neither code is a product verdict, and neither is retried here: the API may
 * have completed (and billed) the request even though its answer was lost.
 */
export class RetailerApiRequestError extends Error {
  constructor(
    public readonly code: 'request_timeout' | 'transport_error',
    public readonly endpoint: string,
  ) {
    super(
      code === 'request_timeout'
        ? 'The API request timed out. Whether it completed on the server is unknown.'
        : 'The API response could not be received. Whether the request completed on the server is unknown.',
    );
    this.name = 'RetailerApiRequestError';
  }
}

export class RetailerApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly userMessage: string,
    public readonly endpoint: string,
    public readonly retryAfterSeconds?: number,
    /**
     * The API's OWN machine-readable code, when the error body carried one.
     *
     * WHY IT EXISTS. The 404 branch below used to throw away the body, so an
     * agent saw a byte-identical `{"error":"not_found","message":"Product not
     * found."}` whether the listing was GONE or whether we had merely been
     * served a different product (`identity_mismatch`). On this surface it is
     * an autonomous agent, not a person, deciding whether to delist — and the
     * two answers demand opposite actions.
     */
    public readonly code?: string,
    /** False on both 404s, true on a transient failure. From the body. */
    public readonly retryable?: boolean,
    /** Present on `identity_mismatch`: the product actually served. */
    public readonly asinMatch?: { state: string; matched_asin: string | null },
    /**
     * Present on `identifier_unconfirmed` (T7, 2026-09-20): the identity check
     * that produced the verdict, so a caller can see WHY without a second
     * request — same trap as `asinMatch` above, wired the same way.
     */
    public readonly identity?: { state: string; method: string | null; page_barcode: string | null; checked_at: string | null },
  ) {
    super(`retailerapi ${status} on ${endpoint}: ${userMessage}`);
    this.name = 'RetailerApiError';
  }
}

/** Above this many seconds, "shortly" is not true: name the wait instead. */
const SHORT_RETRY_MAX_S = 120;

/**
 * The fixed message for a 5xx. Never repeats the body (it can name internals).
 * It must not contradict Retry-After: the Best Buy 503 `retailer_unavailable`
 * can carry up to a day (a monthly spending limit), and "try again shortly"
 * would send an agent into a retry loop it cannot win (retailerapi T7 review B1).
 */
export function fiveXxMessage(code: string | undefined, retryAfter: number | undefined): string {
  const when =
    retryAfter !== undefined && retryAfter > SHORT_RETRY_MAX_S
      ? `Try again in ${retryAfter} seconds.`
      : undefined;
  if (code === 'retailer_unavailable') {
    return (
      'The retailer lookup could not be completed right now. This is not a statement that the retailer ' +
      'does not carry the product; keep your last known good data. ' +
      (retryAfter !== undefined ? `Try again in ${retryAfter} seconds.` : 'Try again later.')
    );
  }
  return `Upstream service issue. ${when ?? 'Try again shortly.'}`;
}

/**
 * Pull the API's structured error fields out of a response body.
 * Defensive: a non-JSON body, or one shaped differently, yields nothing rather
 * than throwing — a parse failure must not turn a 404 into a crash.
 */
export function parseErrorBody(text: string): {
  error?: string;
  code?: string;
  retryable?: boolean;
  asin_match?: { state: string; matched_asin: string | null };
  identity?: { state: string; method: string | null; page_barcode: string | null; checked_at: string | null };
} {
  try {
    const p = JSON.parse(text) as Record<string, unknown>;
    if (!p || typeof p !== 'object') return {};
    return {
      error: typeof p.error === 'string' ? p.error : undefined,
      code: typeof p.code === 'string' ? p.code : undefined,
      retryable: typeof p.retryable === 'boolean' ? p.retryable : undefined,
      asin_match:
        p.asin_match && typeof p.asin_match === 'object' && !Array.isArray(p.asin_match)
          ? (p.asin_match as { state: string; matched_asin: string | null })
          : undefined,
      identity:
        p.identity && typeof p.identity === 'object' && !Array.isArray(p.identity)
          ? (p.identity as { state: string; method: string | null; page_barcode: string | null; checked_at: string | null })
          : undefined,
    };
  } catch {
    return {};
  }
}

// Canonical env var name. We also accept the legacy `RETAILERAPI_API_KEY` for
// back-compat with early-adopter configs that copied the docs before the
// rename — anything customer-visible here must use the canonical name.
export const ENV_VAR_NAME = 'RETAILERAPI_KEY';

export class MissingApiKeyError extends Error {
  constructor() {
    super(
      `${ENV_VAR_NAME} env var is not set. Get a key at ${KEY_DOC_URL} and add it to your MCP client config.`,
    );
    this.name = 'MissingApiKeyError';
  }
}

export interface RetailerApiClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Whole-request deadline (headers + body) in ms. Default DEFAULT_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
}

export class RetailerApiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: RetailerApiClientOptions = {}) {
    // Accept either name. `RETAILERAPI_KEY` is the documented one; the older
    // `RETAILERAPI_API_KEY` is preserved for back-compat with early adopters.
    const apiKey = opts.apiKey ?? process.env.RETAILERAPI_KEY ?? process.env.RETAILERAPI_API_KEY;
    if (!apiKey) throw new MissingApiKeyError();
    this.apiKey = apiKey;
    this.baseUrl = (opts.baseUrl ?? process.env.RETAILERAPI_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // A zero, negative, fractional or oversized value would disable the
    // deadline or fire it at once (Node clamps an overflow to 1 ms): refuse it.
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
      throw new Error(`timeoutMs must be an integer from 1 to ${MAX_TIMER_MS}.`);
    }
    this.timeoutMs = timeoutMs;
  }

  /**
   * Fetch `url` and read its whole body under ONE deadline. On expiry the
   * request is aborted. The race matters as much as the abort: an injected (or
   * misbehaving) transport may ignore the signal, and the caller must still be
   * answered on time. The timer is cleared on every path.
   */
  private async fetchWithDeadline(url: string, path: string, body?: unknown): Promise<{ r: Response; text: string }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject BEFORE aborting, so the abort-driven transport rejection that
        // follows loses the race and the caller sees request_timeout.
        reject(new RetailerApiRequestError('request_timeout', path));
        controller.abort();
      }, this.timeoutMs);
    });
    const exchange = (async () => {
      try {
        const r = await this.fetchImpl(url, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
        });
        const text = await r.text();
        return { r, text };
      } catch {
        // The original error is dropped on purpose — see RetailerApiRequestError.
        throw new RetailerApiRequestError('transport_error', path);
      }
    })();
    try {
      return await Promise.race([exchange, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async get<T = unknown>(path: string, query: Record<string, string | undefined> = {}): Promise<T> {
    return this.send<T>(path, query);
  }

  /** POST a JSON body (POST /products/batch). Same deadline and the same error handling as `get`. */
  async post<T = unknown>(path: string, body: unknown, query: Record<string, string | undefined> = {}): Promise<T> {
    return this.send<T>(path, query, body);
  }

  private async send<T>(path: string, query: Record<string, string | undefined>, body?: unknown): Promise<T> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') params.set(k, v);
    }
    const qs = params.toString();
    const url = `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;

    const { r, text } = await this.fetchWithDeadline(url, path, body);

    // Every non-2xx answer: the API's own `code` and `retryable` ride the
    // error, whatever the status. Until 0.4.4 only the 404 branch read the body,
    // so get_offers' documented 503 `offers_unavailable` reached an agent as a
    // generic `upstream_error`. The MESSAGES stay fixed per status (the API's
    // own `error` string only on 404 and other 4xx, as before): nothing else
    // from the body, and no raw response text.
    const b = r.ok ? {} : parseErrorBody(text);

    if (r.status === 401 || r.status === 403) {
      throw new RetailerApiError(
        r.status,
        `API key invalid or unauthorized. Check ${ENV_VAR_NAME} at ${KEY_DOC_URL}.`,
        path,
        undefined,
        b.code,
        b.retryable,
      );
    }
    if (r.status === 404) {
      // PARSE THE BODY. Two different 404s live here and they demand opposite
      // actions: `not_found` means the listing is gone, `identity_mismatch`
      // means we were served a different product and know nothing about the
      // one asked for. Discarding the body made them byte-identical to an
      // agent — on the one surface where nothing human reads the response.
      throw new RetailerApiError(
        r.status,
        b.error ?? 'Product not found.',
        path,
        undefined,
        b.code,
        b.retryable,
        b.asin_match,
        b.identity,
      );
    }
    if (r.status === 429) {
      const retryAfterRaw = r.headers.get('retry-after');
      const retryAfter = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : undefined;
      const seconds = Number.isFinite(retryAfter) ? retryAfter : 60;
      throw new RetailerApiError(
        r.status,
        `Rate limited. Retry in ${seconds} seconds.`,
        path,
        seconds,
        b.code,
        b.retryable,
      );
    }
    if (r.status >= 500) {
      // A 503 (offers_unavailable, a briefly unavailable dependency) says when
      // to come back in Retry-After; carry it, since an agent never sees headers.
      const retryAfterRaw = r.headers.get('retry-after');
      const retryAfter = retryAfterRaw && /^\d+$/.test(retryAfterRaw.trim())
        ? Number.parseInt(retryAfterRaw, 10)
        : undefined;
      throw new RetailerApiError(
        r.status,
        fiveXxMessage(b.code, retryAfter),
        path,
        retryAfter,
        b.code,
        b.retryable,
      );
    }
    if (!r.ok) {
      // Only surface the API's error string, never raw response text.
      throw new RetailerApiError(
        r.status, b.error || `HTTP ${r.status}`, path, undefined, b.code, b.retryable,
      );
    }

    if (!text) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new RetailerApiError(r.status, 'Invalid JSON returned by upstream.', path);
    }
  }
}
