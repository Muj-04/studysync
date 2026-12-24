import { createClient } from '@/lib/supabase/client';

/**
 * Sends the browser to Stripe's Billing Portal (payment method, invoices,
 * cancel). Resolves with a message to show when the portal could not be
 * opened, and with null when the browser is on its way.
 */
export async function openBillingPortal(returnTo: 'pricing' | 'settings'): Promise<string | null> {
  const { data: { session } } = await createClient().auth.getSession();
  // The buttons that call this are only shown to a signed-in subscriber, so
  // this means the session ended in the meantime.
  if (!session?.access_token) return 'Your session has ended. Sign in again to manage your subscription.';
  try {
    const response = await fetch('/api/stripe/portal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ returnTo }),
    });
    const payload = await response.json() as { url?: string; error?: string };
    if (!response.ok || !payload.url) return payload.error ?? 'Could not open your subscription settings. Try again.';
    window.location.href = payload.url;
    return null;
  } catch {
    return 'Could not open your subscription settings. Check your connection and try again.';
  }
}
