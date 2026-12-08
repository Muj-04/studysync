'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { getMyPrivateProfile } from '@/lib/supabase/profiles';

/**
 * Whether the signed-in user is on a paid plan (Premium, Pro or VIP). 'checking'
 * until the profile loads; if it can't be read, the action stays available and
 * the database rule decides.
 */
export function usePaidPlan(): 'checking' | 'paid' | 'free' {
  const [state, setState] = useState<'checking' | 'paid' | 'free'>('checking');
  useEffect(() => {
    let cancelled = false;
    getMyPrivateProfile(createClient())
      .then((profile) => {
        if (cancelled) return;
        if (!profile) { setState('paid'); return; }
        const paid = profile.is_vip === true || profile.plan === 'premium' || profile.plan === 'pro';
        setState(paid ? 'paid' : 'free');
      })
      .catch(() => { if (!cancelled) setState('paid'); });
    return () => { cancelled = true; };
  }, []);
  return state;
}
