import { effectivePlanLimits, type Plan } from '@/lib/planLimits';

/** Error code /api/ai returns when the caller's plan has no AI requests. */
export const AI_UPGRADE_REQUIRED = 'AI_UPGRADE_REQUIRED';

/** Thrown by the AI client when the server says the plan has no AI. */
export class AIUpgradeRequiredError extends Error {
  readonly code = AI_UPGRADE_REQUIRED;
  constructor(message = 'AI is available on Premium and Pro.') { super(message); this.name = 'AIUpgradeRequiredError'; }
}

/** AI is a paid feature: a plan has it when its monthly AI allowance is above zero. */
export function planHasAI(plan: Plan, isVip: boolean): boolean {
  return effectivePlanLimits(plan, isVip).aiRequestsPerMonth > 0;
}
