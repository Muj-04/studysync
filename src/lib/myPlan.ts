'use client';
import { useEffect, useSyncExternalStore } from 'react';
import { createClient } from '@/lib/supabase/client';
import { getMyPrivateProfile } from '@/lib/supabase/profiles';
import { getSignedInUser } from '@/lib/supabase/signedInUser';
import type { Plan } from '@/lib/planLimits';

/**
 * The signed-in user's plan, shared by every part of the app.
 *
 * Before: each page started out assuming "Free", asked the server, and
 * corrected itself a second later, so paid users saw "Upgrade" before
 * their VIP badge appeared. Now the plan is loaded once and remembered on
 * this device (per account), so the next visit shows it right away while
 * it is checked again in the background. On a first visit nothing
 * plan-specific is shown until the server answers (`known` is false).
 *
 * This only decides what the screen shows. Limits are still enforced by
 * the server, so a remembered plan can never unlock anything. The device
 * copy is removed at sign-out with the other studysync_ keys.
 */
export interface MyPlan {
  /** Plan to show. 'free' while unknown, so limits stay strict until loaded. */
  plan: Plan;
  isVip: boolean;
  /** False until the plan came from this device's memory or the server. */
  known: boolean;
  /** The account the plan belongs to, when known. */
  ownerId: string | null;
  /** True once the server was asked this page load, whether or not it answered. */
  settled: boolean;
}

const STORAGE_KEY = 'studysync_my_plan_v1';
const UNKNOWN: MyPlan = { plan: 'free', isVip: false, known: false, ownerId: null, settled: false };

let snapshot: MyPlan | null = null; // null: not read from the device yet
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function isPlan(value: unknown): value is Plan {
  return value === 'free' || value === 'premium' || value === 'pro';
}

function readDevice(): MyPlan {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return UNKNOWN;
    const value = JSON.parse(raw) as { ownerId?: unknown; plan?: unknown; isVip?: unknown };
    if (typeof value.ownerId !== 'string' || !isPlan(value.plan) || typeof value.isVip !== 'boolean') return UNKNOWN;
    return { plan: value.plan, isVip: value.isVip, known: true, ownerId: value.ownerId, settled: false };
  } catch {
    return UNKNOWN;
  }
}

function set(next: MyPlan): void {
  const prev = snapshot;
  if (prev && prev.plan === next.plan && prev.isVip === next.isVip && prev.known === next.known && prev.ownerId === next.ownerId && prev.settled === next.settled) return;
  snapshot = next;
  try {
    if (next.known && next.ownerId) localStorage.setItem(STORAGE_KEY, JSON.stringify({ ownerId: next.ownerId, plan: next.plan, isVip: next.isVip }));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* storage unavailable: memory only */ }
  for (const listener of listeners) listener();
}

export function getMyPlanSnapshot(): MyPlan {
  if (snapshot === null) snapshot = readDevice();
  return snapshot;
}

export function subscribeMyPlan(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Ask the server for the plan (pages call this when they open, so an upgrade
 * or a plan that ended shows up on the next page). Calls made while a request
 * is on its way share it. When the server can't be reached, what is shown
 * stays as it is: the remembered plan, or nothing on a first visit.
 */
export function loadMyPlan(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    try {
      const { data: { user } } = await getSignedInUser();
      if (!user) { set({ ...UNKNOWN, settled: true }); return; }
      const current = getMyPlanSnapshot();
      // Another account's remembered plan must not stay on screen.
      if (current.ownerId && current.ownerId !== user.id) set(UNKNOWN);
      const profile = await getMyPrivateProfile(createClient());
      if (!profile) { set({ ...getMyPlanSnapshot(), settled: true }); return; } // not readable now; keep what is shown
      set({ plan: isPlan(profile.plan) ? profile.plan : 'free', isVip: profile.is_vip === true, known: true, ownerId: user.id, settled: true });
    } catch {
      // Network problem: keep what is shown and try again on the next call.
      set({ ...getMyPlanSnapshot(), settled: true });
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** Drop the remembered plan (sign-out). */
export function forgetMyPlan(): void {
  set(UNKNOWN);
}

/** The signed-in user's plan for display; see {@link MyPlan}. */
export function useMyPlan(): MyPlan {
  const plan = useSyncExternalStore(subscribeMyPlan, getMyPlanSnapshot, () => UNKNOWN);
  useEffect(() => { void loadMyPlan(); }, []);
  return plan;
}
