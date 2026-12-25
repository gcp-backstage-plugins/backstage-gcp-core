import { GcpCoreError, TelemetryOrigin } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { TelemetryRecorder } from '../helpers/telemetry';
import type { GcpAuth } from './types';

/** Minimal fetch signature, injectable in tests. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' | 'error' | 'follow' },
) => Promise<{ status: number; ok: boolean; text(): Promise<string>; headers?: { get(name: string): string | null } }>;

/** One Google REST call; `target`, `operation` and `origin` feed the telemetry. */
export interface GcpRequest {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  /** An array value repeats the parameter (`assetTypes=a&assetTypes=b`). */
  query?: Record<string, string | number | boolean | undefined | ReadonlyArray<string>>;
  body?: unknown;
  /** A JSON body sent byte for byte (e.g. a signed payload); takes precedence over `body`. */
  rawBody?: string;
  /** For telemetry: the API (`cloudidentity`, `serviceusage`…) and the operation. */
  target: string;
  operation: string;
  origin?: TelemetryOrigin;
  /**
   * Retry on 429, 5xx, timeout or network error. Default: only for idempotent methods (GET, PUT, DELETE; RFC 9110
   * §9.2.2, https://www.rfc-editor.org/rfc/rfc9110#section-9.2.2). A POST opts in only when repeating it is harmless
   * (a read, or an operation the API documents as idempotent).
   */
  retry?: boolean;
  /** `text`: the raw body is returned as a string; `none`: the body is ignored; default `json`. */
  responseType?: 'json' | 'text' | 'none';
}

/** Authenticated Google REST client shared by every gcp-core client. */
export interface GcpHttpClient {
  request<T>(req: GcpRequest): Promise<T>;
}

/** Retry, timeout and telemetry settings of the shared HTTP client. */
export interface GcpHttpClientOptions {
  auth: GcpAuth;
  fetch?: FetchLike;
  telemetry?: TelemetryRecorder;
  /** Attempts of an idempotent call on 429, 5xx and network errors (default 3), with exponential backoff from `retryBaseMs` (default 250 ms). */
  maxAttempts?: number;
  retryBaseMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Hosts allowed to receive the credentials (e.g. Google API hosts only for the ADC token); default: any host. A URL
   * outside it is refused (CONFIG_INVALID) before any header is computed.
   */
  allowedHosts?: (hostname: string) => boolean;
  /** In production only `https:` URLs are called; outside it `http://localhost` too. Default `NODE_ENV === 'production'`. */
  production?: boolean;
}

const LOCALHOST = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Hosts of Google REST APIs (`*.googleapis.com`), the only ones the ADC token of the shared client is sent to. */
export function isGoogleApiHost(hostname: string): boolean {
  return hostname === 'googleapis.com' || hostname.endsWith('.googleapis.com');
}

function isNetworkError(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name;
  return name === 'TimeoutError' || name === 'AbortError' || err instanceof TypeError;
}

/**
 * Authenticated JSON client for Google REST APIs: ADC bearer token, quota project header, bounded retries on 429
 * and 5xx (Google's guidance: https://docs.cloud.google.com/storage/docs/retry-strategy), telemetry, and the
 * suite error codes. Response bodies are never logged.
 */
export function createGcpHttpClient(options: GcpHttpClientOptions): GcpHttpClient {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init) as any);
  const maxAttempts = options.maxAttempts ?? 3;
  const base = options.retryBaseMs ?? 250;
  const sleep = options.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? 30_000;

  const production = options.production ?? process.env.NODE_ENV === 'production';
  const once = async <T>(req: GcpRequest): Promise<T> => {
    const url = new URL(req.url);
    // Credentials never travel in clear nor to an unexpected host (SUITE.md §5 "Links: HTTPS only").
    const local = url.protocol === 'http:' && LOCALHOST.has(url.hostname) && !production;
    if ((url.protocol !== 'https:' && !local) || url.username || url.password) {
      throw new GcpCoreError('CONFIG_INVALID', `${req.target} ${req.operation}: only https URLs are called (http://localhost outside production)`);
    }
    if (options.allowedHosts && !options.allowedHosts(url.hostname)) {
      throw new GcpCoreError('CONFIG_INVALID', `${req.target} ${req.operation}: host not allowed for these credentials`);
    }
    for (const [k, v] of Object.entries(req.query ?? {})) {
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers = await options.auth.getRequestHeaders();
    if (req.body !== undefined || req.rawBody !== undefined) headers['content-type'] = 'application/json';
    const method = req.method ?? 'GET';
    const attempts = (req.retry ?? (method !== 'POST' && method !== 'PATCH')) ? maxAttempts : 1;
    for (let attempt = 1; ; attempt++) {
      let res: Awaited<ReturnType<FetchLike>>;
      let text: string;
      try {
        res = await doFetch(url.toString(), {
          method,
          headers,
          body: req.rawBody ?? (req.body === undefined ? undefined : JSON.stringify(req.body)),
          signal: AbortSignal.timeout(timeoutMs),
          // Never follow a redirect: fetch would resend custom credential headers and the body to another origin.
          redirect: 'manual',
        });
        // An error body is read and dropped (never parsed nor logged): an unread body keeps the connection busy.
        text = res.ok ? await res.text() : ((await res.text().catch(() => '')), '');
      } catch (err) {
        // Timeout (AbortSignal.timeout → TimeoutError), abort, or a network failure (undici: TypeError "fetch failed").
        if (!isNetworkError(err)) throw err;
        if (attempt < attempts) {
          await sleep(base * 2 ** (attempt - 1));
          continue;
        }
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', `${req.target} ${req.operation}: network error or timeout`, {
          target: req.target,
          operation: req.operation,
          network: true,
        });
      }
      if (res.ok) {
        if (req.responseType === 'text') return text as T;
        if (req.responseType === 'none' || !text) return {} as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new GcpCoreError('UPSTREAM_ERROR', `${req.target} ${req.operation}: response is not JSON`, {
            target: req.target,
            operation: req.operation,
          });
        }
      }
      if (res.status >= 300 && res.status < 400) {
        throw new GcpCoreError('UPSTREAM_ERROR', `${req.target} ${req.operation}: redirect refused (HTTP ${res.status})`, {
          target: req.target,
          operation: req.operation,
          status: res.status,
        });
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < attempts) {
        await sleep(base * 2 ** (attempt - 1));
        continue;
      }
      // A forge can answer a rate limit with 403: GitHub says so in the headers
      // (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit).
      const limited = res.status === 403 && (!!res.headers?.get('retry-after') || res.headers?.get('x-ratelimit-remaining') === '0');
      const details = { target: req.target, operation: req.operation, status: res.status, ...(limited ? { rateLimited: true } : {}) };
      if (res.status === 404) throw new GcpCoreError('NOT_FOUND', `${req.target} ${req.operation}: not found`, details);
      if (res.status === 401 || res.status === 403) {
        throw new GcpCoreError('FORBIDDEN', `${req.target} ${req.operation}: permission denied`, details);
      }
      if (res.status === 409) throw new GcpCoreError('CONFLICT', `${req.target} ${req.operation}: conflict`, details);
      if (retryable) {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', `${req.target} ${req.operation}: unavailable`, details);
      }
      throw new GcpCoreError('UPSTREAM_ERROR', `${req.target} ${req.operation}: HTTP ${res.status}`, details);
    }
  };

  return {
    request<T>(req: GcpRequest) {
      if (!options.telemetry) return once<T>(req);
      return options.telemetry.track(
        { target: req.target, operation: req.operation, origin: req.origin ?? 'JOB' },
        () => once<T>(req),
      );
    },
  };
}
