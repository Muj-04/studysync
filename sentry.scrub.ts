import type { Breadcrumb, ErrorEvent, EventHint } from '@sentry/nextjs';

/**
 * beforeSend hook shared by server + edge Sentry configs.
 *
 * Scrubs known token-bearing surfaces before events leave the process:
 *   - Drops the event entirely when DSN is unset (local dev) so we don't
 *     log to a wildcard endpoint.
 *   - Replaces sensitive HTTP headers (Authorization, Cookie, apikey…)
 *     with "[Filtered]". This matters because `sendDefaultPii` is now
 *     `false`, but our route handlers still attach Bearer tokens by hand
 *     in some debug logs that Sentry can pick up via breadcrumbs.
 *   - Walks request.data / extra / contexts and replaces any field whose
 *     name matches the sensitive-field pattern (token, password, secret,
 *     authorization, bearer, jwt, api[_-]?key). Recurses into nested
 *     objects/arrays.
 *
 * Intentionally conservative — false positives ("[Filtered]" appearing
 * on a benign field) are preferable to a Bearer token reaching Sentry.
 */

const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|x-supabase-auth|apikey|api[-_]?key|x-auth-token)$/i;
const SENSITIVE_FIELD  = /(token|password|secret|authorization|bearer|jwt|api[-_]?key|cookie)/i;

const FILTERED = '[Filtered]' as const;

function scrubValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(scrubValue);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_FIELD.test(k)) {
      out[k] = FILTERED;
    } else if (v !== null && typeof v === 'object') {
      out[k] = scrubValue(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function scrubSentryEvent(event: ErrorEvent, _hint?: EventHint): ErrorEvent | null {
  // Drop entirely when DSN not configured (local dev without Sentry).
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return null;

  const req = event.request;
  if (req) {
    if (typeof req.url === 'string') req.url = scrubUrl(req.url);
    if (req.headers && typeof req.headers === 'object') {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        out[k] = SENSITIVE_HEADER.test(k) ? FILTERED : String(v);
      }
      req.headers = out;
    }
    // Cookies object/string — scrap unconditionally.
    if ('cookies' in req && req.cookies) {
      (req as Record<string, unknown>).cookies = FILTERED;
    }
    if (req.data !== undefined) {
      req.data = scrubValue(req.data) as typeof req.data;
    }
    if (req.query_string && typeof req.query_string === 'object') {
      req.query_string = scrubValue(req.query_string) as typeof req.query_string;
    }
  }

  if (event.extra)    event.extra    = scrubValue(event.extra)    as typeof event.extra;
  if (event.contexts) event.contexts = scrubValue(event.contexts) as typeof event.contexts;

  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs.map((crumb) => scrubSentryBreadcrumb(crumb)).filter((crumb): crumb is Breadcrumb => crumb !== null);
  }
  // Error texts often quote the address that failed.
  if (typeof event.message === 'string') event.message = scrubUrlsInText(event.message);
  for (const exception of event.exception?.values ?? []) {
    if (typeof exception.value === 'string') exception.value = scrubUrlsInText(exception.value);
  }
  return event;
}

/**
 * An address without its query string and fragment. That is where this app's
 * addresses carry secrets and personal data: `/auth/callback?code=…`,
 * password-reset `token_hash`, signed Storage links (`?token=…`) and data
 * requests filtered by user id (`?user_id=eq.…`).
 */
export function scrubUrl(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** The same for addresses inside a sentence ("GET https://…/rest/v1/notes?user_id=eq.…"). */
export function scrubUrlsInText(text: string): string {
  return text.replace(/((?:https?:\/\/|\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/g, '$1');
}

const URL_KEY = /(^|[._-])(url|uri|href|from|to|query|search|fragment|referrer)([._-]|$)/i;

function scrubUrlFields<T>(data: T): T {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (SENSITIVE_FIELD.test(key)) out[key] = FILTERED;
    else if (typeof value === 'string') out[key] = URL_KEY.test(key) ? scrubUrl(value) : scrubUrlsInText(value);
    else out[key] = value;
  }
  return out as T;
}

/** Breadcrumbs (requests, navigation, console lines) keep their shape and lose query strings. */
export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (typeof breadcrumb.message === 'string') breadcrumb.message = scrubUrlsInText(breadcrumb.message);
  if (breadcrumb.data) {
    breadcrumb.data = scrubUrlFields(breadcrumb.data);
    // Console breadcrumbs repeat the logged values; the message above is enough.
    if (breadcrumb.category === 'console') delete breadcrumb.data.arguments;
  }
  return breadcrumb;
}

type TransactionLike = {
  request?: { url?: string; query_string?: unknown; headers?: unknown; cookies?: unknown };
  transaction?: string;
  spans?: Array<{ description?: string; data?: Record<string, unknown> }>;
  breadcrumbs?: Breadcrumb[];
};

/** Performance events: the page address and every request span lose their query strings. */
export function scrubSentryTransaction<T extends TransactionLike>(event: T): T | null {
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return null;
  if (event.request) {
    if (typeof event.request.url === 'string') event.request.url = scrubUrl(event.request.url);
    delete event.request.query_string;
    delete event.request.cookies;
  }
  if (typeof event.transaction === 'string') event.transaction = scrubUrl(event.transaction);
  for (const span of event.spans ?? []) {
    if (typeof span.description === 'string') span.description = scrubUrlsInText(span.description);
    if (span.data) span.data = scrubUrlFields(span.data);
  }
  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs.map((crumb) => scrubSentryBreadcrumb(crumb)).filter((crumb): crumb is Breadcrumb => crumb !== null);
  }
  return event;
}
