-- AI-02: AI is a paid feature. The Free plan gets no AI requests; Premium,
-- Pro and VIP keep their caps. reserve_ai_request_v3 reads these numbers, so
-- a free account calling the database directly is refused as well.
-- src/lib/planLimits.ts holds the same numbers (tests/plan-limits-db.test.cjs).
UPDATE public.plan_limits
   SET ai_requests_per_month = 0,
       ai_requests_per_day   = 0
 WHERE plan = 'free';
