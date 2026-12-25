-- ==========================================================================
-- Stokar | Staff Invitation & Acceptance Flow (PostgreSQL / Supabase)
-- 1. Kolom status ('pending' | 'accepted') pada tenant_members
-- 2. Staf yang masih 'pending' tidak bisa membaca/mengubah data toko Owner
--    sampai menekan tombol Terima (Accept)
-- 3. RPC user_list_pending_invites & user_respond_invite (Terima / Tolak)
-- ==========================================================================

-- 1. Tambah kolom status pada tenant_members (anggota lama otomatis 'accepted')
ALTER TABLE public.tenant_members
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'accepted'
  CHECK (status IN ('pending', 'accepted'));

CREATE INDEX IF NOT EXISTS idx_tenant_members_user_status
  ON public.tenant_members(user_id, status);

-- 2. Helper function (non-exposed private schema) untuk cek keanggotaan yang sudah diterima
CREATE OR REPLACE FUNCTION private.is_accepted_tenant_member(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenant_members
    WHERE tenant_id = p_tenant_id
      AND user_id = (select auth.uid())
      AND status = 'accepted'
  );
$$;

REVOKE ALL ON FUNCTION private.is_accepted_tenant_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_accepted_tenant_member(uuid) TO authenticated;

-- 3. Perketat RLS pada months, products, cashflows agar hanya member 'accepted' yang punya akses
DROP POLICY IF EXISTS "months_select_member" ON public.months;
CREATE POLICY "months_select_member" ON public.months
  FOR SELECT TO authenticated
  USING (private.is_accepted_tenant_member(tenant_id));

DROP POLICY IF EXISTS "products_select_member" ON public.products;
CREATE POLICY "products_select_member" ON public.products
  FOR SELECT TO authenticated
  USING (private.is_accepted_tenant_member(tenant_id));

DROP POLICY IF EXISTS "products_insert_member" ON public.products;
CREATE POLICY "products_insert_member" ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (private.is_accepted_tenant_member(tenant_id));

DROP POLICY IF EXISTS "products_update_member" ON public.products;
CREATE POLICY "products_update_member" ON public.products
  FOR UPDATE TO authenticated
  USING (private.is_accepted_tenant_member(tenant_id))
  WITH CHECK (private.is_accepted_tenant_member(tenant_id));

DROP POLICY IF EXISTS "cashflows_select_member" ON public.cashflows;
CREATE POLICY "cashflows_select_member" ON public.cashflows
  FOR SELECT TO authenticated
  USING (private.is_accepted_tenant_member(tenant_id));

DROP POLICY IF EXISTS "cashflows_insert_member" ON public.cashflows;
CREATE POLICY "cashflows_insert_member" ON public.cashflows
  FOR INSERT TO authenticated
  WITH CHECK (private.is_accepted_tenant_member(tenant_id));

-- 4. Update tenant_list_members agar menyertakan kolom status ('accepted' / 'pending')
DROP FUNCTION IF EXISTS public.tenant_list_members(uuid);
CREATE FUNCTION public.tenant_list_members(p_tenant_id uuid)
RETURNS TABLE (
  user_id uuid,
  email text,
  full_name text,
  role text,
  status text,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_accepted_tenant_member(p_tenant_id) THEN
    RAISE EXCEPTION 'Akses ditolak';
  END IF;

  RETURN QUERY
  SELECT
    tm.user_id,
    u.email::text,
    COALESCE(
      u.raw_user_meta_data ->> 'full_name',
      u.raw_user_meta_data ->> 'name',
      split_part(COALESCE(u.email, ''), '@', 1)
    )::text AS full_name,
    tm.role,
    tm.status,
    tm.created_at
  FROM public.tenant_members tm
  LEFT JOIN auth.users u ON u.id = tm.user_id
  WHERE tm.tenant_id = p_tenant_id
  ORDER BY (tm.role = 'owner') DESC, (tm.status = 'accepted') DESC, tm.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_list_members(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_list_members(uuid) TO authenticated;

-- 5. Update tenant_add_staff: kirim invitasi dengan status = 'pending'
CREATE OR REPLACE FUNCTION public.tenant_add_staff(p_tenant_id uuid, p_email text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_plan text;
  v_active boolean;
  v_expires date;
  v_owner_id uuid;
  v_member_count integer;
  v_target_user_id uuid;
  v_existing_status text;
BEGIN
  SELECT owner_id, plan, is_active, plan_expires_at
  INTO v_owner_id, v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = p_tenant_id;

  IF v_owner_id IS NULL OR v_owner_id <> (select auth.uid()) THEN
    RAISE EXCEPTION 'Hanya pemilik toko yang dapat mengundang user.';
  END IF;

  IF NOT COALESCE(v_active, false) OR (v_expires IS NOT NULL AND v_expires < current_date) THEN
    RAISE EXCEPTION 'Masa aktif tidak berlaku. Silakan hubungi Admin via WhatsApp.';
  END IF;

  IF v_plan <> 'pro' THEN
    RAISE EXCEPTION 'Multi user (hingga 3 user) hanya tersedia di Paket Pro. Silakan Upgrade ke Pro.';
  END IF;

  SELECT count(*) INTO v_member_count
  FROM public.tenant_members
  WHERE tenant_id = p_tenant_id;

  IF v_member_count >= 3 THEN
    RAISE EXCEPTION 'Batas maksimal Paket Pro adalah 3 user (termasuk undangan yang menunggu konfirmasi).';
  END IF;

  SELECT id INTO v_target_user_id
  FROM auth.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'Email "%" belum terdaftar. Minta user login sekali ke Stokar terlebih dahulu.', p_email;
  END IF;

  SELECT status INTO v_existing_status
  FROM public.tenant_members
  WHERE tenant_id = p_tenant_id AND user_id = v_target_user_id;

  IF v_existing_status = 'pending' THEN
    RAISE EXCEPTION 'Undangan untuk email ini sudah dikirim dan sedang menunggu konfirmasi user.';
  ELSIF v_existing_status IS NOT NULL THEN
    RAISE EXCEPTION 'User tersebut sudah terdaftar sebagai anggota toko ini.';
  END IF;

  INSERT INTO public.tenant_members (tenant_id, user_id, role, status)
  VALUES (p_tenant_id, v_target_user_id, 'staff', 'pending');
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_add_staff(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_add_staff(uuid, text) TO authenticated;

-- 6. RPC baru: Daftar undangan mengelola toko yang masih pending untuk user yang login
CREATE OR REPLACE FUNCTION public.user_list_pending_invites()
RETURNS TABLE (
  tenant_id uuid,
  tenant_name text,
  owner_name text,
  owner_email text,
  plan text,
  invited_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
BEGIN
  v_uid := (select auth.uid());
  IF v_uid IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    t.id AS tenant_id,
    t.name AS tenant_name,
    COALESCE(
      u.raw_user_meta_data ->> 'full_name',
      u.raw_user_meta_data ->> 'name',
      split_part(COALESCE(u.email, ''), '@', 1),
      'Pemilik Toko'
    )::text AS owner_name,
    COALESCE(u.email, '')::text AS owner_email,
    t.plan,
    tm.created_at AS invited_at
  FROM public.tenant_members tm
  JOIN public.tenants t ON t.id = tm.tenant_id
  LEFT JOIN auth.users u ON u.id = t.owner_id
  WHERE tm.user_id = v_uid
    AND tm.role = 'staff'
    AND tm.status = 'pending'
    AND t.is_active = true
  ORDER BY tm.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.user_list_pending_invites() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_list_pending_invites() TO authenticated;

-- 7. RPC baru: Staf menerima (accept) atau menolak (decline) undangan mengelola toko
CREATE OR REPLACE FUNCTION public.user_respond_invite(p_tenant_id uuid, p_accept boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_active boolean;
  v_expires date;
BEGIN
  v_uid := (select auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Silakan login terlebih dahulu.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_members
    WHERE tenant_id = p_tenant_id
      AND user_id = v_uid
      AND role = 'staff'
      AND status = 'pending'
  ) THEN
    RAISE EXCEPTION 'Undangan tidak ditemukan atau sudah diproses.';
  END IF;

  IF p_accept THEN
    SELECT is_active, plan_expires_at
    INTO v_active, v_expires
    FROM public.tenants
    WHERE id = p_tenant_id;

    IF NOT COALESCE(v_active, false) OR (v_expires IS NOT NULL AND v_expires < current_date) THEN
      RAISE EXCEPTION 'Toko pengundang saat ini sedang tidak aktif.';
    END IF;

    UPDATE public.tenant_members
    SET status = 'accepted'
    WHERE tenant_id = p_tenant_id
      AND user_id = v_uid
      AND role = 'staff'
      AND status = 'pending';
  ELSE
    DELETE FROM public.tenant_members
    WHERE tenant_id = p_tenant_id
      AND user_id = v_uid
      AND role = 'staff'
      AND status = 'pending';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.user_respond_invite(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_respond_invite(uuid, boolean) TO authenticated;
