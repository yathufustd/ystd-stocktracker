-- ==========================================================================
-- Stokar | Free Plan = Lifetime (Gratis Selamanya, Tanpa Masa Aktif / Trial)
-- 1. Hapus plan_expires_at pada seluruh tenant Free (set NULL)
-- 2. Toko pribadi pertama Free dibuat tanpa batas masa aktif (plan_expires_at = NULL)
-- 3. Validasi masa aktif hanya berlaku untuk paket Pro (dan suspend is_active = false)
-- ==========================================================================

-- 1. Ubah seluruh akun Free yang sudah ada menjadi Lifetime (tanpa tanggal kedaluwarsa)
UPDATE public.tenants
SET plan_expires_at = NULL
WHERE plan = 'free' AND plan_expires_at IS NOT NULL;

-- 2. Perbarui trigger pendaftaran toko: Free = Lifetime (plan_expires_at = NULL)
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
    -- Toko pribadi pertama selalu Free Lifetime (tanpa masa aktif / trial)
    NEW.plan := 'free';
    NEW.is_active := true;
    NEW.plan_expires_at := NULL;
    RETURN NEW;
  END IF;

  IF NOT v_has_pro THEN
    RAISE EXCEPTION 'Fitur buka toko kedua khusus untuk Paket Pro. Silakan Upgrade ke Pro.';
  END IF;

  IF v_owned_count >= 3 THEN
    RAISE EXCEPTION 'Batas maksimal Paket Pro adalah 3 toko pribadi.';
  END IF;

  NEW.plan := 'pro';
  NEW.is_active := true;
  NEW.plan_expires_at := v_pro_expires;
  RETURN NEW;
END;
$$;

-- 3. Trigger proteksi tulis data: hanya kunci jika is_active = false atau Pro kedaluwarsa
CREATE OR REPLACE FUNCTION private.enforce_tenant_active_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tid uuid;
  v_plan text;
  v_active boolean;
  v_expires date;
BEGIN
  IF private.is_superadmin() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_tid := COALESCE(NEW.tenant_id, OLD.tenant_id);

  SELECT plan, is_active, plan_expires_at
  INTO v_plan, v_active, v_expires
  FROM public.tenants
  WHERE id = v_tid;

  IF NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'Akses toko sedang terkunci. Silakan hubungi Admin via WhatsApp.';
  END IF;

  IF v_plan = 'pro' AND v_expires IS NOT NULL AND v_expires < current_date THEN
    RAISE EXCEPTION 'Masa aktif Pro berakhir. Seluruh fitur terkunci, silakan hubungi Admin via WhatsApp.';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- 4. Perbarui trigger batas produk Free (tanpa cek trial untuk Free)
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

  IF v_plan = 'pro' AND v_expires IS NOT NULL AND v_expires < current_date THEN
    RAISE EXCEPTION 'Masa aktif langganan Pro berakhir. Silakan hubungi Admin untuk perpanjangan.';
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

-- 5. Perbarui trigger batas arsip bulan Free (tanpa cek trial untuk Free)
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

  IF v_plan = 'pro' AND v_expires IS NOT NULL AND v_expires < current_date THEN
    RAISE EXCEPTION 'Masa aktif langganan Pro berakhir. Silakan hubungi Admin untuk perpanjangan.';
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

-- 6. Perbarui RPC owner_delete_month agar Free tidak pernah dianggap expired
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
    RAISE EXCEPTION 'Toko tidak ditemukan.';
  END IF;

  IF v_owner_id <> v_uid THEN
    RAISE EXCEPTION 'Hanya pemilik toko yang berhak menghapus periode bulan.';
  END IF;

  IF NOT COALESCE(v_is_active, true) OR (v_plan = 'pro' AND v_plan_expires_at IS NOT NULL AND v_plan_expires_at < current_date) THEN
    RAISE EXCEPTION 'Akses atau masa aktif toko telah berakhir. Hubungi Admin untuk aktivasi.';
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
