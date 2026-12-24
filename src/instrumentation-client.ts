// Sentry in the browser. Next.js runs this file in every browser before the app
// starts (see node_modules/next/dist/docs: instrumentation-client). It is the
// only browser Sentry setup: the older sentry.client.config.ts is not loaded
// by this version of Next.js and was removed.
import * as Sentry from '@sentry/nextjs';
import { scrubSentryBreadcrumb, scrubSentryEvent, scrubSentryTransaction } from '../sentry.scrub';
import { sentryEnabled, sentryEnvironment } from './lib/sentryEnvironment';

Sentry.init({
  // From the environment, like the server and edge setups. Without it the SDK
  // stays off and every capture call does nothing (local runs, forks).
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  enabled: sentryEnabled(),
  // production / preview / development, so preview errors are not counted as production.
  environment: sentryEnvironment(),

  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 0,

  // No session replay: a replay records what is on the screen, and here that
  // is the user's own study material.
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 0,

  // Do not attach IP addresses, cookies or request headers.
  sendDefaultPii: false,

  ignoreErrors: [
    'ResizeObserver loop limit exceeded',
    'ResizeObserver loop completed with undelivered notifications',
    'ChunkLoadError',
    'Network request failed',
    'Failed to fetch',
    'AbortError',
  ],

  // Addresses carry tokens here (sign-in codes, password-reset hashes, signed
  // file links, ids in data requests): query strings are removed everywhere.
  beforeSend: scrubSentryEvent,
  beforeSendTransaction: scrubSentryTransaction,
  beforeBreadcrumb: scrubSentryBreadcrumb,
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
