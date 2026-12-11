'use client';

import { useMyPlan } from '@/lib/myPlan';
import { planHasAI } from '@/lib/aiAccess';

/**
 * Whether the signed-in user's plan includes AI. 'checking' until the plan is
 * known (remembered on this device or loaded); if it can't be read, AI stays
 * available and the server decides.
 */
export function useAIAccess(): 'checking' | 'allowed' | 'locked' {
  const { plan, isVip, known, settled } = useMyPlan();
  if (!known) return settled ? 'allowed' : 'checking';
  return planHasAI(plan, isVip) ? 'allowed' : 'locked';
}
