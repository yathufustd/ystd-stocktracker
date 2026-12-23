-- ==========================================================================
-- YSTD StockTracker | Free vs Pro Limits, 60-Day Trial & Multi-Kasir RPCs
-- Jalankan file ini di Supabase SQL Editor (https://supabase.com/dashboard)
-- ==========================================================================

-- 1. Pastikan kolom plan_expires_at dan admin_notes tersedia
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS plan_expires_at date,
  ADD COLUMN IF NOT EXISTS admin_notes text NOT NULL DEFAULT '';

-- Isi otomatis trial 60 hari untuk tenant Free lama yang belum punya plan_expires_at
UPDATE public.tenants
SET plan_expires_at = (created_at::date + interval '60 days')::date
WHERE plan = 'free' AND plan_expires_at IS NULL;

-- 2. Trigger otomatis set trial 60 hari saat tenant Free baru dibuat
CREATE OR REPLACE FUNCTION private.set_default_trial_expiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.plan = 'free' AND NEW.plan_expires_at IS NULL THEN
    NEW.plan_expires_at := (current_date + interval '60 days')::date;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tenants_default_trial ON public.tenants;
CREATE TRIGGER trg_tenants_default_trial
  BEFORE INSERT ON public.tenants
  FOR EACH ROW
  EXECUTE FUNCTION private.set_default_trial_expiry();

-- 3. Trigger proteksi batas produk Free (maks 10 produk per bulan) & cek masa berlaku
CREATE OR REPLACE FUNCTION private.enforce_product_plan_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_plan text;
  v_active boolean;
  v_expires date;
  v_count integer;
BEGIN
  SELECT plan, is_active, plan_expires_at
  INTO v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = NEW.tenant_id;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses toko sedang nonaktif.';
  END IF;

  IF v_expires IS NOT NULL AND v_expires < current_date THEN
    RAISE EXCEPTION 'Masa trial atau langganan berakhir. Silakan Upgrade ke Pro.';
  END IF;

  IF v_plan = 'free' THEN
    SELECT count(*) INTO v_count
    FROM public.products
    WHERE tenant_id = NEW.tenant_id AND month_id = NEW.month_id;

    IF v_count >= 10 THEN
      RAISE EXCEPTION 'Paket Gratis maksimal 10 produk. Silakan Upgrade ke Pro untuk produk unlimited.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_plan_limit ON public.products;
CREATE TRIGGER trg_products_plan_limit
  BEFORE INSERT ON public.products
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_product_plan_limit();

-- 4. Trigger proteksi batas arsip rekap bulanan Free (maks 2 bulan)
CREATE OR REPLACE FUNCTION private.enforce_month_plan_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_plan text;
  v_active boolean;
  v_expires date;
  v_count integer;
BEGIN
  SELECT plan, is_active, plan_expires_at
  INTO v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = NEW.tenant_id;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses toko sedang nonaktif.';
  END IF;

  IF v_expires IS NOT NULL AND v_expires < current_date THEN
    RAISE EXCEPTION 'Masa trial atau langganan berakhir. Silakan Upgrade ke Pro.';
  END IF;

  IF v_plan = 'free' THEN
    SELECT count(*) INTO v_count
    FROM public.months
    WHERE tenant_id = NEW.tenant_id;

    IF v_count >= 2 THEN
      RAISE EXCEPTION 'Paket Gratis maksimal 2 bulan arsip rekap. Silakan Upgrade ke Pro untuk rekap unlimited.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_months_plan_limit ON public.months;
CREATE TRIGGER trg_months_plan_limit
  BEFORE INSERT ON public.months
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_month_plan_limit();

-- 5. RPC Multi-Kasir: Lihat daftar anggota / kasir di toko aktif
CREATE OR REPLACE FUNCTION public.tenant_list_members(p_tenant_id uuid)
RETURNS TABLE (
  user_id uuid,
  email text,
  full_name text,
  role text,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_members tm
    WHERE tm.tenant_id = p_tenant_id AND tm.user_id = (select auth.uid())
  ) THEN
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
    tm.created_at
  FROM public.tenant_members tm
  LEFT JOIN auth.users u ON u.id = tm.user_id
  WHERE tm.tenant_id = p_tenant_id
  ORDER BY (tm.role = 'owner') DESC, tm.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_list_members(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_list_members(uuid) TO authenticated;

-- 6. RPC Multi-Kasir: Tambah kasir baru (Khusus Pro, maksimal 3 user termasuk pemilik)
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
BEGIN
  SELECT owner_id, plan, is_active, plan_expires_at
  INTO v_owner_id, v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = p_tenant_id;

  IF v_owner_id IS NULL OR v_owner_id <> (select auth.uid()) THEN
    RAISE EXCEPTION 'Hanya pemilik toko yang dapat menambahkan kasir.';
  END IF;

  IF NOT COALESCE(v_active, false) OR (v_expires IS NOT NULL AND v_expires < current_date) THEN
    RAISE EXCEPTION 'Masa langganan tidak aktif. Silakan perpanjang Paket Pro.';
  END IF;

  IF v_plan <> 'pro' THEN
    RAISE EXCEPTION 'Multi kasir (hingga 3 user) hanya tersedia di Paket Pro. Silakan Upgrade ke Pro.';
  END IF;

  SELECT count(*) INTO v_member_count
  FROM public.tenant_members
  WHERE tenant_id = p_tenant_id;

  IF v_member_count >= 3 THEN
    RAISE EXCEPTION 'Batas maksimal Paket Pro adalah 3 user (1 pemilik dan 2 kasir).';
  END IF;

  SELECT id INTO v_target_user_id
  FROM auth.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'Email "%" belum terdaftar. Minta kasir login sekali ke YSTD StockTracker terlebih dahulu.', p_email;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.tenant_members
    WHERE tenant_id = p_tenant_id AND user_id = v_target_user_id
  ) THEN
    RAISE EXCEPTION 'User tersebut sudah terdaftar sebagai anggota toko ini.';
  END IF;

  INSERT INTO public.tenant_members (tenant_id, user_id, role)
  VALUES (p_tenant_id, v_target_user_id, 'staff');
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_add_staff(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_add_staff(uuid, text) TO authenticated;

-- 7. RPC Multi-Kasir: Hapus kasir (khusus pemilik, tidak bisa hapus pemilik)
CREATE OR REPLACE FUNCTION public.tenant_remove_staff(p_tenant_id uuid, p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner_id uuid;
BEGIN
  SELECT owner_id INTO v_owner_id FROM public.tenants WHERE id = p_tenant_id;

  IF v_owner_id IS NULL OR v_owner_id <> (select auth.uid()) THEN
    RAISE EXCEPTION 'Hanya pemilik toko yang dapat menghapus kasir.';
  END IF;

  IF p_user_id = v_owner_id THEN
    RAISE EXCEPTION 'Pemilik toko tidak dapat dihapus.';
  END IF;

  DELETE FROM public.tenant_members
  WHERE tenant_id = p_tenant_id AND user_id = p_user_id AND role = 'staff';
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_remove_staff(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_remove_staff(uuid, uuid) TO authenticated;
