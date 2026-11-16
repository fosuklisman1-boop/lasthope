-- ============================================================================
-- 20261117_restrict_guest_orders_select.sql
--
-- PREPARED, NOT APPLIED. Apply ONLY AFTER the code from the security pass
-- (S3a/S3b on feat/security-hardening-2) is deployed to production:
--   * GET  /api/guest/order/[reference]  (strict ref, masked phone, rate limit)
--   * POST /api/guest/track              (guest tracker, masked phone, rate limit)
--   * app/guest/purchase + app/guest/order-status no longer read `orders`
--     with the browser (anon) client.
-- Applying it earlier breaks the guest tracker / order-status pages of the
-- still-deployed old build (they read `orders` directly with the anon key).
--
-- WHY: the baseline policy
--     CREATE POLICY orders_select_guest ON public.orders
--       FOR SELECT TO public USING (user_id IS NULL);
-- lets ANYONE holding the public anon key read every guest order row,
-- including email, phone_number/customer_phone and payment_metadata
-- (provider_data from Paystack). All legitimate guest reads now go through
-- service-role server routes that return minimal, masked data.
--
-- Remaining SELECT policies on public.orders after this migration:
--   * orders_select_own                        (auth.uid() = user_id)
--   * "Shop owners can view their shop orders" (authenticated shop owner)
-- Server code uses the service-role client and is unaffected by RLS.
--
-- SIDE EFFECT to be aware of: app/admin/orders subscribes to realtime
-- postgres_changes on `orders` with the browser client. Realtime honours RLS,
-- so after this migration the admin page will no longer auto-refresh on
-- GUEST order changes (it never did for other users' orders either). Manual
-- refresh / the API-based list are unaffected. If live refresh is wanted, add
-- a dedicated admin SELECT policy (see OPTIONAL block at the bottom).
--
-- Idempotent: safe to run more than once.
-- ============================================================================

BEGIN;

-- 1. The known anon-readable guest policy (migrations/00_baseline_schema.sql).
DROP POLICY IF EXISTS orders_select_guest ON public.orders;

-- 2. Defensive sweep: any other SELECT policy on public.orders that is open to
--    anon/public and keys on "user_id IS NULL" (e.g. an older name carried over
--    from the MDataGH fork). Only SELECT policies are touched; INSERT/UPDATE/ALL
--    policies are reported, not dropped.
DO $$
DECLARE
    p record;
BEGIN
    FOR p IN
        SELECT policyname, cmd
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'orders'
          AND (roles && ARRAY['public', 'anon']::name[])
          AND regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') ILIKE '%user_id IS NULL%'
    LOOP
        IF p.cmd = 'SELECT' THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.orders', p.policyname);
            RAISE NOTICE 'Dropped guest-readable SELECT policy % on public.orders', p.policyname;
        ELSE
            RAISE NOTICE 'Review manually: policy % (%) on public.orders keys on user_id IS NULL', p.policyname, p.cmd;
        END IF;
    END LOOP;
END
$$;

COMMIT;

-- Verify after applying (expect no row with qual containing "user_id IS NULL"
-- for cmd = SELECT):
--   SELECT policyname, cmd, roles, qual FROM pg_policies
--   WHERE schemaname = 'public' AND tablename = 'orders';

-- ----------------------------------------------------------------------------
-- ROLLBACK (idempotent). Restores the previous (insecure) behaviour; only use
-- if a still-deployed build needs anon reads of guest orders.
-- ----------------------------------------------------------------------------
-- BEGIN;
-- DROP POLICY IF EXISTS orders_select_guest ON public.orders;
-- CREATE POLICY orders_select_guest ON public.orders
--     AS PERMISSIVE FOR SELECT TO public USING ((user_id IS NULL));
-- COMMIT;

-- ----------------------------------------------------------------------------
-- OPTIONAL (not part of the fix; owner decision): let admins/sub-admins keep
-- realtime auto-refresh on app/admin/orders for all orders.
-- ----------------------------------------------------------------------------
-- DROP POLICY IF EXISTS orders_select_admin ON public.orders;
-- CREATE POLICY orders_select_admin ON public.orders
--     AS PERMISSIVE FOR SELECT TO authenticated
--     USING (EXISTS (SELECT 1 FROM public.users u
--                    WHERE u.id = auth.uid() AND u.role IN ('admin', 'sub-admin')));
