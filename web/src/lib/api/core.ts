import type {
  ApiErrorCode,
  HostPathErrorCode,
} from '../../../../server/src/contracts.js';
import { supportsIdempotency } from '../../../../server/src/contracts.js';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | HostPathErrorCode | null;
  readonly operationId: string | null;
  readonly payload: Record<string, unknown> | null;

  constructor(
    status: number,
    message: string,
    code: ApiErrorCode | HostPathErrorCode | null = null,
    operationId: string | null = null,
    payload: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.operationId = operationId;
    this.payload = payload;
  }
}

export interface HubClientOptions {
  baseUrl?: string;
  fetcher?: typeof fetch;
  credentials?: RequestCredentials;
}

export interface HubClient {
  readonly baseUrl: string;
  url(path: string): string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

export function createHubClient(options: HubClientOptions = {}): HubClient {
  const baseUrl = (options.baseUrl ?? '/api').replace(/\/+$/, '');
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const credentials = options.credentials ?? 'same-origin';
  const url = (path: string) => `${baseUrl}/${path.replace(/^\/+/, '')}`;

  return {
    baseUrl,
    url,
    fetch(path, init) {
      return fetcher(url(path), {
        credentials,
        ...init,
      });
    },
  };
}

let activeHubClient = createHubClient();
let csrfToken: string | null = null;

export function configureHubClient(client: HubClient): void {
  activeHubClient = client;
  csrfToken = null;
}

export function fetchHubStream(path: string, init?: RequestInit): Promise<Response> {
  return activeHubClient.fetch(path, init);
}

export function hubUrl(path: string): string {
  return activeHubClient.url(path);
}

/** CSRF header for raw (non-JSON) mutations such as media uploads. */
export function csrfAuthHeaders(): Record<string, string> | undefined {
  return csrfToken ? { 'X-CSRF-Token': csrfToken } : undefined;
}

function isHtmlContentType(contentType: string): boolean {
  return /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
}

function looksLikeHtmlBody(text: string): boolean {
  const head = text.trimStart().slice(0, 64).toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function parseJsonResponse<T>(response: Response, path: string, text: string): T {
  const contentType = response.headers.get('content-type') ?? '';
  if (isHtmlContentType(contentType) || looksLikeHtmlBody(text)) {
    throw new ApiError(
      response.status,
      `Expected JSON from ${path} but received HTML (${contentType || 'unknown content-type'}). Check whether navigation left the Gateway origin or hit an SPA fallback.`,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ApiError(
      response.status,
      `Expected JSON from ${path} but received invalid JSON (${contentType || 'unknown content-type'}): ${reason}`,
    );
  }
}

export async function request<T>(path: string, init?: RequestInit, retried = false): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  headers.set('Accept', 'application/json');
  if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (csrfToken && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    headers.set('X-CSRF-Token', csrfToken);
  }
  if (
    supportsIdempotency(method, path) &&
    !headers.has('Idempotency-Key')
  ) {
    headers.set('Idempotency-Key', globalThis.crypto.randomUUID());
  }
  const response = await activeHubClient.fetch(path, {
    ...init,
    headers,
  });

  if (!response.ok) {
    const error = await parseApiError(response);
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS' &&
      response.status === 403 &&
      error.code === ('csrf_token_invalid' as ApiErrorCode) &&
      !retried
    ) {
      await fetchCsrfToken();
      return request<T>(path, init, true);
    }
    throw error;
  }

  const text = await response.text();
  if (!text) {
    const contentType = response.headers.get('content-type') ?? '';
    if (isHtmlContentType(contentType)) {
      throw new ApiError(
        response.status,
        `Expected JSON from ${path} but received HTML (${contentType}). Check whether navigation left the Gateway origin or hit an SPA fallback.`,
      );
    }
    return {} as T;
  }
  return parseJsonResponse<T>(response, path, text);
}

/**
 * User-triggered reads must never leave a spinner permanently disabled when the
 * Gateway, SSH host, or a very large transcript stops responding.
 */
export async function requestWithTimeout<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
): Promise<T> {
  const controller = new AbortController();
  const externalSignal = init.signal;
  const abortFromExternal = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', abortFromExternal, { once: true });
    }
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await request<T>(path, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) {
      throw new ApiError(504, `Request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', abortFromExternal);
    }
  }
}

export async function parseApiError(response: Response): Promise<ApiError> {
  let detail = response.statusText || `HTTP ${response.status}`;
  let code: ApiErrorCode | HostPathErrorCode | null = null;
  let operationId: string | null = null;
  let payload: Record<string, unknown> | null = null;
  try {
    const body = await response.json() as {
      code?: ApiErrorCode | HostPathErrorCode;
      error?: unknown;
      message?: unknown;
      operationId?: unknown;
    };
    payload = body as Record<string, unknown>;
    const nested =
      body.error && typeof body.error === 'object'
        ? body.error as {
            code?: ApiErrorCode | HostPathErrorCode;
            message?: unknown;
          }
        : null;
    const candidate = nested?.message ?? body.error ?? body.message;
    if (typeof candidate === 'string' && candidate.trim()) detail = candidate;
    code = body.code ?? nested?.code ?? null;
    operationId = typeof body.operationId === 'string' ? body.operationId : null;
  } catch {
    // Non-JSON error bodies keep the status text.
  }
  return new ApiError(response.status, detail, code, operationId, payload);
}

export async function fetchCsrfToken(): Promise<void> {
  const response = await activeHubClient.fetch('/auth/csrf');
  if (!response.ok) throw await parseApiError(response);
  const text = await response.text();
  const body = parseJsonResponse<{ token?: unknown; csrfToken?: unknown }>(
    response,
    '/auth/csrf',
    text,
  );
  const token = typeof body.token === 'string'
    ? body.token
    : typeof body.csrfToken === 'string' ? body.csrfToken : null;
  if (!token) throw new ApiError(response.status, 'CSRF token response was invalid');
  csrfToken = token;
}

export function jsonBody(value: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  };
}
