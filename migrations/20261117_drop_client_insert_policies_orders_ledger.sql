-- ============================================================================
-- 20261117_drop_client_insert_policies_orders_ledger.sql
--
-- ALREADY APPLIED to production on 2026-11-17 via the Supabase MCP.
-- This file records that change in the repo. Re-running it does nothing,
-- because both statements are idempotent.
--
-- WHY:
--   * orders_insert_own (baseline): FOR INSERT TO public
--       WITH CHECK ((auth.uid() = user_id) OR (user_id IS NULL))
--     let anyone with the anon key insert a guest order (user_id NULL), and
--     let any signed-in user insert their own order, with payment_status
--     'paid' and no payment or wallet debit. Fulfillment is manual, so forged
--     rows would look paid in the admin queue.
--   * wallet_transactions_insert_own (baseline): FOR INSERT TO public
--       WITH CHECK ((auth.uid() = user_id))
--     let a signed-in user write arbitrary ledger rows for themselves.
--
-- No client code inserts into either table. Every write goes through
-- service-role server code, which bypasses RLS. A read-only audit before
-- the drop found 0 guest orders and no forged rows.
-- ============================================================================

DROP POLICY IF EXISTS orders_insert_own ON public.orders;
DROP POLICY IF EXISTS wallet_transactions_insert_own ON public.wallet_transactions;

-- ----------------------------------------------------------------------------
-- ROLLBACK (idempotent). Restores the previous, insecure behaviour.
-- ----------------------------------------------------------------------------
-- DROP POLICY IF EXISTS orders_insert_own ON public.orders;
-- CREATE POLICY orders_insert_own ON public.orders
--     AS PERMISSIVE FOR INSERT TO public
--     WITH CHECK (((auth.uid() = user_id) OR (user_id IS NULL)));
-- DROP POLICY IF EXISTS wallet_transactions_insert_own ON public.wallet_transactions;
-- CREATE POLICY wallet_transactions_insert_own ON public.wallet_transactions
--     AS PERMISSIVE FOR INSERT TO public
--     WITH CHECK ((auth.uid() = user_id));
