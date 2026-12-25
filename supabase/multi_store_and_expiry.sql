-- ==========================================================================
-- Stokar | Multi-Store Pro Gate & Strict Expiry Lock (PostgreSQL / Supabase)
-- 1. Toko pribadi pertama (termasuk bagi staf yang belum punya toko) = GRATIS
-- 2. Buka toko kedua s.d. ketiga (maks. 3 toko pribadi) = Khusus Paket PRO
-- 3. Kunci mutasi data (INSERT/UPDATE/DELETE) jika masa aktif toko habis
-- ==========================================================================

-- 1. Trigger: Cek batas buka toko kedua (khusus Pro) & proteksi spoofing paket
CREATE OR REPLACE FUNCTION private.enforce_multi_store_pro_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owned_count integer;
  v_has_pro boolean;
  v_pro_expires date;
BEGIN
  -- Super Admin memiliki otoritas penuh (bypass batas user biasa)
  IF private.is_superadmin() THEN
    IF NEW.plan = 'free' AND NEW.plan_expires_at IS NULL THEN
      NEW.plan_expires_at := (current_date + interval '60 days')::date;
    END IF;
    RETURN NEW;
  END IF;

  -- Hitung jumlah toko pribadi yang sudah dimiliki user ini
  SELECT
    count(*),
    COALESCE(bool_or(
      plan = 'pro'
      AND is_active = true
      AND (plan_expires_at IS NULL OR plan_expires_at >= current_date)
    ), false),
    MAX(CASE
      WHEN plan = 'pro' AND is_active = true AND (plan_expires_at IS NULL OR plan_expires_at >= current_date)
      THEN plan_expires_at
      ELSE NULL
    END)
  INTO v_owned_count, v_has_pro, v_pro_expires
  FROM public.tenants
  WHERE owner_id = NEW.owner_id;

  IF v_owned_count = 0 THEN
    -- Toko pribadi pertama selalu Free + Trial 60 hari (mencegah spoof Pro via API)
    NEW.plan := 'free';
    NEW.is_active := true;
    NEW.plan_expires_at := (current_date + interval '60 days')::date;
    RETURN NEW;
  END IF;

  -- Toko kedua dan ketiga wajib memiliki minimal 1 toko Pro yang masih aktif
  IF NOT v_has_pro THEN
    RAISE EXCEPTION 'Fitur buka toko kedua khusus untuk Paket Pro. Silakan Upgrade ke Pro.';
  END IF;

  -- Batas maksimal Multi Toko Paket Pro adalah 3 toko pribadi
  IF v_owned_count >= 3 THEN
    RAISE EXCEPTION 'Batas maksimal Paket Pro adalah 3 toko pribadi.';
  END IF;

  -- Toko tambahan milik akun Pro otomatis mewarisi status Pro & masa aktifnya
  NEW.plan := 'pro';
  NEW.is_active := true;
  NEW.plan_expires_at := v_pro_expires;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tenants_default_trial ON public.tenants;
DROP TRIGGER IF EXISTS trg_tenants_multi_store_limit ON public.tenants;
CREATE TRIGGER trg_tenants_multi_store_limit
  BEFORE INSERT ON public.tenants
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_multi_store_pro_limit();

-- 2. Trigger kunci penuh (INSERT/UPDATE/DELETE) pada products saat masa aktif habis
CREATE OR REPLACE FUNCTION private.enforce_tenant_active_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tid uuid;
  v_active boolean;
  v_expires date;
BEGIN
  IF private.is_superadmin() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_tid := COALESCE(NEW.tenant_id, OLD.tenant_id);

  SELECT is_active, plan_expires_at
  INTO v_active, v_expires
  FROM public.tenants
  WHERE id = v_tid;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses toko sedang terkunci. Silakan hubungi Admin via WhatsApp.';
  END IF;

  IF v_expires IS NOT NULL AND v_expires < current_date THEN
    RAISE EXCEPTION 'Masa aktif akun berakhir. Seluruh fitur terkunci, silakan hubungi Admin via WhatsApp.';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_products_active_write ON public.products;
CREATE TRIGGER trg_products_active_write
  BEFORE UPDATE OR DELETE ON public.products
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_tenant_active_write();

DROP TRIGGER IF EXISTS trg_cashflows_active_write ON public.cashflows;
CREATE TRIGGER trg_cashflows_active_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.cashflows
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_tenant_active_write();

-- 3. Perbarui pesan error pada tenant_add_staff agar menyebut Stokar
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
    RAISE EXCEPTION 'Hanya pemilik toko yang dapat menambahkan user.';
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
    RAISE EXCEPTION 'Batas maksimal Paket Pro adalah 3 user (1 pemilik dan 2 pengelola).';
  END IF;

  SELECT id INTO v_target_user_id
  FROM auth.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'Email "%" belum terdaftar. Minta user login sekali ke Stokar terlebih dahulu.', p_email;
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
