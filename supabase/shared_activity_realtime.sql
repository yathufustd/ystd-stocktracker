-- ==========================================================================
-- Stokar | Shared Activity History (Pemilik & Staf Satu Riwayat + Realtime)
-- 1. Tambah kolom actor_role ('owner' | 'staff') agar jelas siapa pelaku
-- 2. Pastikan is_accepted_tenant_member mencakup owner & seluruh staf accepted
-- 3. Aktifkan Supabase Realtime pada public.activity_logs agar perubahan dari
--    Pemilik maupun Staf langsung muncul otomatis di perangkat masing-masing
-- ==========================================================================

ALTER TABLE public.activity_logs
  ADD COLUMN IF NOT EXISTS actor_role text NOT NULL DEFAULT 'owner'
  CHECK (actor_role IN ('owner', 'staff'));

-- Backfill actor_role untuk log lama berdasarkan role di tenant_members
UPDATE public.activity_logs al
SET actor_role = COALESCE(
  (
    SELECT tm.role
    FROM public.tenant_members tm
    WHERE tm.tenant_id = al.tenant_id AND tm.user_id = al.actor_id
    LIMIT 1
  ),
  CASE WHEN EXISTS (
    SELECT 1 FROM public.tenants t
    WHERE t.id = al.tenant_id AND t.owner_id = al.actor_id
  ) THEN 'owner' ELSE 'staff' END
);

-- Pastikan helper keanggotaan selalu mengizinkan Owner dan seluruh Staf 'accepted'
CREATE OR REPLACE FUNCTION private.is_accepted_tenant_member(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenants
    WHERE id = p_tenant_id AND owner_id = (select auth.uid())
  ) OR EXISTS (
    SELECT 1 FROM public.tenant_members
    WHERE tenant_id = p_tenant_id
      AND user_id = (select auth.uid())
      AND status = 'accepted'
  );
$$;

-- Aktifkan Realtime publication untuk public.activity_logs (idempotent)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'activity_logs'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.activity_logs;
  END IF;
END $$;
