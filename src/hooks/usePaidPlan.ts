'use client';

import { useMyPlan } from '@/lib/myPlan';

/**
 * Whether the signed-in user is on a paid plan (Premium, Pro or VIP). 'checking'
 * until the plan is known (remembered on this device or loaded); if it can't be
 * read, the action stays available and the database rule decides.
 */
export function usePaidPlan(): 'checking' | 'paid' | 'free' {
  const { plan, isVip, known, settled } = useMyPlan();
  if (!known) return settled ? 'paid' : 'checking';
  return isVip || plan === 'premium' || plan === 'pro' ? 'paid' : 'free';
}
