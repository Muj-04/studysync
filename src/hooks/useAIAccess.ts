'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { getMyPrivateProfile } from '@/lib/supabase/profiles';
import { planHasAI } from '@/lib/aiAccess';
import type { Plan } from '@/lib/planLimits';

/**
 * Whether the signed-in user's plan includes AI. 'checking' until the profile
 * loads; if it can't be read, AI stays available and the server decides.
 */
export function useAIAccess(): 'checking' | 'allowed' | 'locked' {
  const [access, setAccess] = useState<'checking' | 'allowed' | 'locked'>('checking');
  useEffect(() => {
    let cancelled = false;
    getMyPrivateProfile(createClient())
      .then((profile) => {
        if (cancelled) return;
        if (!profile) { setAccess('allowed'); return; }
        const plan = (profile.plan === 'pro' || profile.plan === 'premium' ? profile.plan : 'free') as Plan;
        setAccess(planHasAI(plan, profile.is_vip === true) ? 'allowed' : 'locked');
      })
      .catch(() => { if (!cancelled) setAccess('allowed'); });
    return () => { cancelled = true; };
  }, []);
  return access;
}
