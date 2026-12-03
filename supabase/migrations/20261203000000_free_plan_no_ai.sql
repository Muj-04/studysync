-- AI-02: AI on the Free plan is a 3-request taste (3 a month, 3 a day);
-- Premium, Pro and VIP keep their caps. reserve_ai_request_v3 reads these
-- numbers, so the cap holds even for a client calling the database directly.
-- src/lib/planLimits.ts holds the same numbers (tests/plan-limits-db.test.cjs).
UPDATE public.plan_limits
   SET ai_requests_per_month = 3,
       ai_requests_per_day   = 3
 WHERE plan = 'free';

-- Hardening found while reviewing AI access:
-- 1. profiles_lock_privileged_cols only ran on UPDATE. A client inserting its
--    own profile row (possible only if the signup trigger had not made one)
--    could have set plan/is_vip. Inserts by clients now get safe defaults.
CREATE OR REPLACE FUNCTION public.profiles_insert_safe_defaults()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user IN ('service_role', 'postgres', 'supabase_admin', 'supabase_auth_admin') THEN
    RETURN NEW;
  END IF;
  NEW.plan := 'free';
  NEW.is_vip := false;
  NEW.referral_code := NULL;
  NEW.referral_expires_at := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.profiles_insert_safe_defaults() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS profiles_insert_safe_defaults ON public.profiles;
CREATE TRIGGER profiles_insert_safe_defaults BEFORE INSERT ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.profiles_insert_safe_defaults();

-- 2. Usage counters are written only by the server (service role). Row-level
--    security already refused client writes; the grants now say so too.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.ai_usage FROM anon, authenticated;
REVOKE TRUNCATE ON public.profiles FROM anon, authenticated;
