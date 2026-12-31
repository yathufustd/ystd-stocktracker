-- ==========================================================================
-- Stokar | Free Fallback (10 Last-Accessed Products) & Custom Category Order
-- 1. Tambah last_accessed_at pada public.products + index komposit
-- 2. Tambah category_order (jsonb) pada public.tenants
-- 3. Jika Pro habis masa aktif atau kembali ke Free:
--    - Otomatis kembali ke perilaku Free (tidak mengunci seluruh akun kecuali is_active = false)
--    - Semua fitur Pro terkunci (Multi Usaha ke-2/ke-3, Multi User/Staf, Unduh Laporan)
--    - Hanya 10 produk terakhir diakses (last_accessed_at DESC) yang bisa diakses/diubah
-- ==========================================================================

-- 1. Kolom last_accessed_at pada public.products
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS last_accessed_at timestamptz;

UPDATE public.products
SET last_accessed_at = COALESCE(last_accessed_at, GREATEST(updated_at, created_at), now())
WHERE last_accessed_at IS NULL;

ALTER TABLE public.products
  ALTER COLUMN last_accessed_at SET DEFAULT now(),
  ALTER COLUMN last_accessed_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_products_tenant_month_accessed
  ON public.products(tenant_id, month_id, last_accessed_at DESC, updated_at DESC);

-- 2. Kolom category_order pada public.tenants
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS category_order jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 3. Helper: Apakah sebuah tenant merupakan usaha pribadi pertama milik owner?
CREATE OR REPLACE FUNCTION private.is_primary_owned_tenant(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.tenants t
    WHERE t.id = p_tenant_id
      AND t.id = (
        SELECT t2.id
        FROM public.tenants t2
        WHERE t2.owner_id = t.owner_id
        ORDER BY t2.created_at ASC, t2.id ASC
        LIMIT 1
      )
  );
$$;

REVOKE ALL ON FUNCTION private.is_primary_owned_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_primary_owned_tenant(uuid) TO authenticated;

-- 4. Helper: Apakah paket Pro usaha saat ini aktif secara efektif?
CREATE OR REPLACE FUNCTION private.is_effective_pro(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.tenants t
    WHERE t.id = p_tenant_id
      AND t.is_active = true
      AND t.plan = 'pro'
      AND (t.plan_expires_at IS NULL OR t.plan_expires_at >= current_date)
  );
$$;

REVOKE ALL ON FUNCTION private.is_effective_pro(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_effective_pro(uuid) TO authenticated;

-- 5. Perbarui trigger buka usaha baru (istilah Usaha)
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
  IF private.is_superadmin() THEN
    IF NEW.plan = 'free' THEN
      NEW.plan_expires_at := NULL;
    END IF;
    RETURN NEW;
  END IF;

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
    NEW.plan := 'free';
    NEW.is_active := true;
    NEW.plan_expires_at := NULL;
    RETURN NEW;
  END IF;

  IF NOT v_has_pro THEN
    RAISE EXCEPTION 'Fitur buka usaha kedua khusus untuk Paket Pro. Silakan Upgrade ke Pro.';
  END IF;

  IF v_owned_count >= 3 THEN
    RAISE EXCEPTION 'Batas maksimal Paket Pro adalah 3 usaha pribadi.';
  END IF;

  NEW.plan := 'pro';
  NEW.is_active := true;
  NEW.plan_expires_at := v_pro_expires;
  RETURN NEW;
END;
$$;

-- 6. Trigger proteksi tulis data saat Free / Pro berakhir -> kembali ke Free:
--    - Jika is_active = false (suspend), tolak penuh.
--    - Jika kembali ke Free (plan = free ATAU plan_expires_at < current_date):
--      a) Kunci usaha ke-2 dan ke-3 (Multi Usaha khusus Pro)
--      b) Kunci akses tulis Staf (Multi User khusus Pro)
--      c) Pada UPDATE produk, hanya izinkan 10 produk terakhir diakses (last_accessed_at DESC)
CREATE OR REPLACE FUNCTION private.enforce_tenant_active_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tid uuid;
  v_owner_id uuid;
  v_plan text;
  v_active boolean;
  v_expires date;
  v_is_pro boolean;
  v_in_top10 boolean;
BEGIN
  IF private.is_superadmin() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_tid := COALESCE(NEW.tenant_id, OLD.tenant_id);

  SELECT owner_id, plan, is_active, plan_expires_at
  INTO v_owner_id, v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = v_tid;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses usaha sedang terkunci. Silakan hubungi Admin via WhatsApp.';
  END IF;

  v_is_pro := (v_plan = 'pro' AND (v_expires IS NULL OR v_expires >= current_date));

  IF NOT v_is_pro THEN
    IF NOT private.is_primary_owned_tenant(v_tid) THEN
      RAISE EXCEPTION 'Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses kembali usaha ini.';
    END IF;

    IF (select auth.uid()) IS DISTINCT FROM v_owner_id THEN
      RAISE EXCEPTION 'Fitur Multi User terkunci pada Paket Free. Minta pemilik usaha Upgrade ke Pro.';
    END IF;

    IF TG_TABLE_NAME = 'products' AND TG_OP = 'UPDATE' THEN
      SELECT EXISTS (
        SELECT 1
        FROM (
          SELECT p.id
          FROM public.products p
          WHERE p.tenant_id = v_tid AND p.month_id = OLD.month_id
          ORDER BY p.last_accessed_at DESC, p.updated_at DESC, p.created_at DESC, p.id ASC
          LIMIT 10
        ) allowed
        WHERE allowed.id = OLD.id
      ) INTO v_in_top10;

      IF NOT COALESCE(v_in_top10, false) THEN
        RAISE EXCEPTION 'Paket Free hanya dapat mengakses 10 produk terakhir diakses. Upgrade ke Pro untuk membuka seluruh produk.';
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- 7. Trigger batas tambah produk baru (INSERT pada public.products)
CREATE OR REPLACE FUNCTION private.enforce_product_plan_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner_id uuid;
  v_plan text;
  v_active boolean;
  v_expires date;
  v_is_pro boolean;
  v_count integer;
BEGIN
  IF private.is_superadmin() THEN
    RETURN NEW;
  END IF;

  SELECT owner_id, plan, is_active, plan_expires_at
  INTO v_owner_id, v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = NEW.tenant_id;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses usaha sedang nonaktif.';
  END IF;

  v_is_pro := (v_plan = 'pro' AND (v_expires IS NULL OR v_expires >= current_date));

  IF NOT v_is_pro THEN
    IF NOT private.is_primary_owned_tenant(NEW.tenant_id) THEN
      RAISE EXCEPTION 'Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses usaha ini.';
    END IF;

    IF (select auth.uid()) IS DISTINCT FROM v_owner_id THEN
      RAISE EXCEPTION 'Fitur Multi User terkunci pada Paket Free. Minta pemilik usaha Upgrade ke Pro.';
    END IF;

    SELECT count(*) INTO v_count
    FROM public.products
    WHERE tenant_id = NEW.tenant_id AND month_id = NEW.month_id;

    IF v_count >= 10 THEN
      RAISE EXCEPTION 'Paket Free maksimal 10 produk. Silakan Upgrade ke Pro untuk produk unlimited.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 8. Trigger buat Bulan Baru (aktif di Free & Pro selama usaha utama aktif)
CREATE OR REPLACE FUNCTION private.enforce_month_plan_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner_id uuid;
  v_plan text;
  v_active boolean;
  v_expires date;
  v_is_pro boolean;
BEGIN
  IF private.is_superadmin() THEN
    RETURN NEW;
  END IF;

  SELECT owner_id, plan, is_active, plan_expires_at
  INTO v_owner_id, v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = NEW.tenant_id;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses usaha sedang nonaktif.';
  END IF;

  v_is_pro := (v_plan = 'pro' AND (v_expires IS NULL OR v_expires >= current_date));

  IF NOT v_is_pro THEN
    IF NOT private.is_primary_owned_tenant(NEW.tenant_id) THEN
      RAISE EXCEPTION 'Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses usaha ini.';
    END IF;

    IF (select auth.uid()) IS DISTINCT FROM v_owner_id THEN
      RAISE EXCEPTION 'Hanya pemilik usaha yang dapat membuat bulan baru.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 9. Perbarui RPC owner_delete_month (tetap bisa dipakai di Free pada usaha utama)
CREATE OR REPLACE FUNCTION public.owner_delete_month(
  p_tenant_id uuid,
  p_month_id uuid,
  p_confirm_label text
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_owner_id uuid;
  v_is_active boolean;
  v_plan text;
  v_plan_expires_at date;
  v_is_pro boolean;
  v_month_key text;
  v_month_count integer;
  v_month_names text[] := ARRAY[
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];
  v_year text;
  v_m_idx integer;
  v_expected_label text;
  v_norm_input text;
BEGIN
  v_uid := (select auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Silakan login terlebih dahulu.';
  END IF;

  SELECT owner_id, is_active, plan, plan_expires_at
  INTO v_owner_id, v_is_active, v_plan, v_plan_expires_at
  FROM public.tenants
  WHERE id = p_tenant_id;

  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'Usaha tidak ditemukan.';
  END IF;

  IF v_owner_id <> v_uid THEN
    RAISE EXCEPTION 'Hanya pemilik usaha yang berhak menghapus periode bulan.';
  END IF;

  IF NOT COALESCE(v_is_active, true) THEN
    RAISE EXCEPTION 'Akses usaha sedang nonaktif. Hubungi Admin untuk aktivasi.';
  END IF;

  v_is_pro := (v_plan = 'pro' AND (v_plan_expires_at IS NULL OR v_plan_expires_at >= current_date));
  IF NOT v_is_pro AND NOT private.is_primary_owned_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses usaha ini.';
  END IF;

  SELECT month_key
  INTO v_month_key
  FROM public.months
  WHERE id = p_month_id AND tenant_id = p_tenant_id;

  IF v_month_key IS NULL THEN
    RAISE EXCEPTION 'Periode bulan tidak ditemukan.';
  END IF;

  SELECT count(*)
  INTO v_month_count
  FROM public.months
  WHERE tenant_id = p_tenant_id;

  IF v_month_count < 2 THEN
    RAISE EXCEPTION 'Tidak dapat menghapus satu-satunya periode bulan yang tersisa.';
  END IF;

  v_year := split_part(v_month_key, '-', 1);
  v_m_idx := split_part(v_month_key, '-', 2)::integer;
  v_expected_label := v_month_names[v_m_idx] || ' ' || v_year;
  v_norm_input := lower(trim(COALESCE(p_confirm_label, '')));

  IF v_norm_input <> lower(v_expected_label) AND v_norm_input <> lower(v_month_key) THEN
    RAISE EXCEPTION 'Teks konfirmasi tidak cocok. Ketik persis: %', v_expected_label;
  END IF;

  DELETE FROM public.months
  WHERE id = p_month_id AND tenant_id = p_tenant_id;
END;
$$;
