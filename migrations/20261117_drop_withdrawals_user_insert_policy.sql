-- ============================================================================
-- 20261117_drop_withdrawals_user_insert_policy.sql
--
-- PREPARED, NOT APPLIED.
-- APPLY ONLY AFTER the withdrawals route change is deployed (POST
-- /api/user/withdrawals now inserts with the service-role client). If you
-- apply it earlier, the still-deployed old build, which inserts with the user
-- session, fails to create withdrawal requests.
--
-- WHY: the policy
--   "Users can create their own withdrawal requests" ON public.withdrawals
--     FOR INSERT TO public WITH CHECK ((auth.uid() = user_id))
-- let any signed-in user insert a pending withdrawal of ANY amount straight
-- through PostgREST with the anon key and their session. That bypasses the
-- withdrawals_held hold, the minimum and the balance checks in the API
-- route. Every legitimate insert now goes through service-role code, and the
-- admin approval re-checks the live balance.
--
-- Idempotent: safe to run more than once.
-- ============================================================================

DROP POLICY IF EXISTS "Users can create their own withdrawal requests" ON public.withdrawals;

-- ----------------------------------------------------------------------------
-- ROLLBACK (idempotent). Restores the previous, insecure behaviour.
-- ----------------------------------------------------------------------------
-- DROP POLICY IF EXISTS "Users can create their own withdrawal requests" ON public.withdrawals;
-- CREATE POLICY "Users can create their own withdrawal requests" ON public.withdrawals
--     AS PERMISSIVE FOR INSERT TO public
--     WITH CHECK ((auth.uid() = user_id));
