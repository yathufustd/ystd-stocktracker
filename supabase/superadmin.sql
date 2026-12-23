-- ==========================================================================
-- StokarS | Super Admin Schema & Secure RPCs
-- Khusus akun superadmin: yathufustd@gmail.com & wildan.rizkyhrp@gmail.com
-- Jalankan file ini di Supabase SQL Editor (https://supabase.com/dashboard)
-- ==========================================================================

-- 1. Tambah kolom manajemen langganan & catatan admin di tabel tenants
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS plan_expires_at date,
  ADD COLUMN IF NOT EXISTS admin_notes text NOT NULL DEFAULT '';

-- 2. Daftar email Super Admin di schema private (tidak bisa diakses/diubah dari API publik)
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE TABLE IF NOT EXISTS private.superadmin_emails (
  email text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE private.superadmin_emails FROM PUBLIC, anon, authenticated;

INSERT INTO private.superadmin_emails (email)
VALUES
  ('yathufustd@gmail.com'),
  ('wildan.rizkyhrp@gmail.com')
ON CONFLICT (email) DO NOTHING;

-- 3. Fungsi verifikasi Super Admin berbasis auth.uid() & email terverifikasi di auth.users
CREATE OR REPLACE FUNCTION private.is_superadmin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users u
    JOIN private.superadmin_emails sa ON lower(sa.email) = lower(u.email)
    WHERE u.id = (select auth.uid())
      AND u.email_confirmed_at IS NOT NULL
  );
$$;

REVOKE ALL ON FUNCTION private.is_superadmin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_superadmin() TO authenticated;

-- 4. RPC: Cek apakah user saat ini Super Admin
CREATE OR REPLACE FUNCTION public.admin_check()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT private.is_superadmin();
$$;

REVOKE ALL ON FUNCTION public.admin_check() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_check() TO authenticated;

-- 5. RPC: Ambil semua daftar tenant beserta profil pemilik & statistik pemakaian
CREATE OR REPLACE FUNCTION public.admin_list_tenants()
RETURNS TABLE (
  id uuid,
  name text,
  plan text,
  is_active boolean,
  plan_expires_at date,
  admin_notes text,
  created_at timestamptz,
  updated_at timestamptz,
  owner_id uuid,
  owner_email text,
  owner_name text,
  owner_provider text,
  owner_last_sign_in timestamptz,
  member_count bigint,
  month_count bigint,
  product_count bigint,
  total_laku bigint,
  total_omzet bigint,
  total_stor bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  RETURN QUERY
  SELECT
    t.id,
    t.name,
    t.plan,
    t.is_active,
    t.plan_expires_at,
    t.admin_notes,
    t.created_at,
    t.updated_at,
    t.owner_id,
    u.email::text AS owner_email,
    COALESCE(
      u.raw_user_meta_data ->> 'full_name',
      u.raw_user_meta_data ->> 'name',
      split_part(COALESCE(u.email, ''), '@', 1)
    )::text AS owner_name,
    COALESCE(u.raw_app_meta_data ->> 'provider', 'email')::text AS owner_provider,
    u.last_sign_in_at AS owner_last_sign_in,
    (SELECT count(*) FROM public.tenant_members tm WHERE tm.tenant_id = t.id) AS member_count,
    (SELECT count(*) FROM public.months m WHERE m.tenant_id = t.id) AS month_count,
    (SELECT count(*) FROM public.products p WHERE p.tenant_id = t.id) AS product_count,
    COALESCE((SELECT sum(p.barang_laku) FROM public.products p WHERE p.tenant_id = t.id), 0)::bigint AS total_laku,
    COALESCE((SELECT sum(p.barang_laku::bigint * p.harga_jual::bigint) FROM public.products p WHERE p.tenant_id = t.id), 0)::bigint AS total_omzet,
    COALESCE((SELECT sum(p.barang_laku::bigint * p.harga_stor::bigint) FROM public.products p WHERE p.tenant_id = t.id), 0)::bigint AS total_stor
  FROM public.tenants t
  LEFT JOIN auth.users u ON u.id = t.owner_id
  ORDER BY t.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_tenants() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_tenants() TO authenticated;

-- 6. RPC: Daftar user terdaftar (untuk memudahkan Super Admin memilih pemilik saat tambah tenant)
CREATE OR REPLACE FUNCTION public.admin_list_users()
RETURNS TABLE (
  id uuid,
  email text,
  full_name text,
  provider text,
  created_at timestamptz,
  last_sign_in_at timestamptz,
  tenant_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  RETURN QUERY
  SELECT
    u.id,
    u.email::text,
    COALESCE(
      u.raw_user_meta_data ->> 'full_name',
      u.raw_user_meta_data ->> 'name',
      split_part(COALESCE(u.email, ''), '@', 1)
    )::text AS full_name,
    COALESCE(u.raw_app_meta_data ->> 'provider', 'email')::text AS provider,
    u.created_at,
    u.last_sign_in_at,
    (SELECT count(*) FROM public.tenant_members tm WHERE tm.user_id = u.id) AS tenant_count
  FROM auth.users u
  ORDER BY u.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_users() TO authenticated;

-- 7. RPC: Super Admin Tambah Tenant Baru untuk email user terdaftar
CREATE OR REPLACE FUNCTION public.admin_create_tenant(
  p_owner_email text,
  p_name text,
  p_plan text DEFAULT 'free',
  p_plan_expires_at date DEFAULT NULL,
  p_admin_notes text DEFAULT '',
  p_month_key text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner_id uuid;
  v_tenant_id uuid;
  v_mk text;
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  IF char_length(trim(COALESCE(p_name, ''))) < 1 THEN
    RAISE EXCEPTION 'Nama toko tidak boleh kosong';
  END IF;

  IF p_plan NOT IN ('free', 'pro') THEN
    RAISE EXCEPTION 'Paket harus free atau pro';
  END IF;

  SELECT u.id INTO v_owner_id
  FROM auth.users u
  WHERE lower(u.email) = lower(trim(p_owner_email))
  LIMIT 1;

  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'Email "%" belum terdaftar di sistem. Minta pemilik toko login Google / daftar terlebih dahulu.', p_owner_email;
  END IF;

  INSERT INTO public.tenants (owner_id, name, plan, is_active, plan_expires_at, admin_notes)
  VALUES (v_owner_id, trim(p_name), p_plan, true, p_plan_expires_at, COALESCE(trim(p_admin_notes), ''))
  RETURNING id INTO v_tenant_id;

  INSERT INTO public.tenant_members (tenant_id, user_id, role)
  VALUES (v_tenant_id, v_owner_id, 'owner')
  ON CONFLICT (tenant_id, user_id) DO NOTHING;

  v_mk := COALESCE(NULLIF(trim(COALESCE(p_month_key, '')), ''), to_char(now(), 'YYYY-MM'));
  INSERT INTO public.months (tenant_id, month_key)
  VALUES (v_tenant_id, v_mk)
  ON CONFLICT (tenant_id, month_key) DO NOTHING;

  RETURN v_tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_create_tenant(text, text, text, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_create_tenant(text, text, text, date, text, text) TO authenticated;

-- 8. RPC: Super Admin Update Profil, Paket, Status Aktif, Jatuh Tempo & Catatan Tenant
CREATE OR REPLACE FUNCTION public.admin_update_tenant(
  p_tenant_id uuid,
  p_name text,
  p_plan text,
  p_is_active boolean,
  p_plan_expires_at date DEFAULT NULL,
  p_admin_notes text DEFAULT ''
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  IF p_plan NOT IN ('free', 'pro') THEN
    RAISE EXCEPTION 'Paket harus free atau pro';
  END IF;

  UPDATE public.tenants
  SET
    name = trim(p_name),
    plan = p_plan,
    is_active = p_is_active,
    plan_expires_at = p_plan_expires_at,
    admin_notes = COALESCE(trim(p_admin_notes), ''),
    updated_at = now()
  WHERE id = p_tenant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tenant tidak ditemukan';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_tenant(uuid, text, text, boolean, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_update_tenant(uuid, text, text, boolean, date, text) TO authenticated;

-- 9. RPC: Super Admin Hapus Tenant dengan Verifikasi Nama Toko Persis (Anti Salah Hapus)
CREATE OR REPLACE FUNCTION public.admin_delete_tenant(
  p_tenant_id uuid,
  p_confirm_name text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_real_name text;
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  SELECT name INTO v_real_name FROM public.tenants WHERE id = p_tenant_id;
  IF v_real_name IS NULL THEN
    RAISE EXCEPTION 'Tenant tidak ditemukan';
  END IF;

  IF lower(trim(COALESCE(p_confirm_name, ''))) <> lower(trim(v_real_name)) THEN
    RAISE EXCEPTION 'Verifikasi gagal: nama toko yang diketik tidak cocok dengan "%"', v_real_name;
  END IF;

  DELETE FROM public.tenants WHERE id = p_tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_delete_tenant(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_tenant(uuid, text) TO authenticated;

-- 10. RPC: Super Admin Backup Seluruh Data Semua Tenant & Transaksi (JSON Lengkap)
CREATE OR REPLACE FUNCTION public.admin_backup_all()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  RETURN jsonb_build_object(
    'exported_at', now(),
    'app', 'YSTD StockTracker',
    'scope', 'all_tenants',
    'tenants', COALESCE((SELECT jsonb_agg(row_to_json(t)) FROM public.tenants t), '[]'::jsonb),
    'tenant_members', COALESCE((SELECT jsonb_agg(row_to_json(tm)) FROM public.tenant_members tm), '[]'::jsonb),
    'months', COALESCE((SELECT jsonb_agg(row_to_json(m)) FROM public.months m), '[]'::jsonb),
    'products', COALESCE((SELECT jsonb_agg(row_to_json(p)) FROM public.products p), '[]'::jsonb),
    'cashflows', COALESCE((SELECT jsonb_agg(row_to_json(c)) FROM public.cashflows c), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_backup_all() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_backup_all() TO authenticated;

-- 11. RPC: Super Admin Backup 1 Tenant Spesifik & Seluruh Transaksinya (JSON Lengkap)
CREATE OR REPLACE FUNCTION public.admin_backup_tenant(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant jsonb;
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin';
  END IF;

  SELECT to_jsonb(t) INTO v_tenant FROM public.tenants t WHERE t.id = p_tenant_id;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Tenant tidak ditemukan';
  END IF;

  RETURN jsonb_build_object(
    'exported_at', now(),
    'app', 'YSTD StockTracker',
    'scope', 'single_tenant',
    'tenant', v_tenant,
    'tenant_members', COALESCE((SELECT jsonb_agg(row_to_json(tm)) FROM public.tenant_members tm WHERE tm.tenant_id = p_tenant_id), '[]'::jsonb),
    'months', COALESCE((SELECT jsonb_agg(row_to_json(m)) FROM public.months m WHERE m.tenant_id = p_tenant_id), '[]'::jsonb),
    'products', COALESCE((SELECT jsonb_agg(row_to_json(p)) FROM public.products p WHERE p.tenant_id = p_tenant_id), '[]'::jsonb),
    'cashflows', COALESCE((SELECT jsonb_agg(row_to_json(c)) FROM public.cashflows c WHERE c.tenant_id = p_tenant_id), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_backup_tenant(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_backup_tenant(uuid) TO authenticated;
