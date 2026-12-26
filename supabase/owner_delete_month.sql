-- ==========================================================================
-- Stokar | Strict Owner Delete Month RPC & Owner-Only Month Delete Policy
-- Syarat wajib di sisi server:
-- 1. Pemanggil adalah pemilik (owner_id = auth.uid()) toko tersebut
-- 2. Toko aktif & masa aktif belum berakhir
-- 3. Toko memiliki lebih dari 1 bulan (minimal tersisa 1 periode bulan)
-- 4. Teks konfirmasi cocok persis dengan nama bulan (misal "Desember 2026")
--    atau kode bulan ("2026-12")
-- 5. Menghapus bulan akan CASCADE menghapus produk, transaksi kas, dan
--    riwayat aktivitas milik bulan tersebut
-- ==========================================================================

-- Perketat policy DELETE pada public.months agar hanya Pemilik yang bisa hapus
DROP POLICY IF EXISTS "months_delete_member" ON public.months;
DROP POLICY IF EXISTS "months_delete_owner" ON public.months;
CREATE POLICY "months_delete_owner" ON public.months
  FOR DELETE TO authenticated
  USING (private.is_tenant_owner(tenant_id));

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
  v_created_at timestamptz;
  v_effective_exp date;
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

  -- 1. Pastikan toko ada dan milik user yang sedang login
  SELECT owner_id, is_active, plan, plan_expires_at, created_at
  INTO v_owner_id, v_is_active, v_plan, v_plan_expires_at, v_created_at
  FROM public.tenants
  WHERE id = p_tenant_id;

  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'Toko tidak ditemukan.';
  END IF;

  IF v_owner_id <> v_uid THEN
    RAISE EXCEPTION 'Hanya pemilik toko yang berhak menghapus periode bulan.';
  END IF;

  -- 2. Pastikan toko aktif dan masa aktif belum berakhir
  v_effective_exp := COALESCE(
    v_plan_expires_at,
    CASE WHEN v_plan = 'free' THEN (v_created_at AT TIME ZONE 'UTC')::date + 60 ELSE NULL END
  );
  IF NOT COALESCE(v_is_active, true) OR (v_effective_exp IS NOT NULL AND v_effective_exp < current_date) THEN
    RAISE EXCEPTION 'Masa aktif toko telah berakhir. Hubungi Admin untuk aktivasi.';
  END IF;

  -- 3. Pastikan bulan ada di toko ini
  SELECT month_key
  INTO v_month_key
  FROM public.months
  WHERE id = p_month_id AND tenant_id = p_tenant_id;

  IF v_month_key IS NULL THEN
    RAISE EXCEPTION 'Periode bulan tidak ditemukan.';
  END IF;

  -- 4. Minimal harus tersisa 1 bulan di toko
  SELECT count(*)
  INTO v_month_count
  FROM public.months
  WHERE tenant_id = p_tenant_id;

  IF v_month_count < 2 THEN
    RAISE EXCEPTION 'Tidak dapat menghapus satu-satunya periode bulan yang tersisa.';
  END IF;

  -- 5. Validasi ketik ulang nama bulan persis sama (case-insensitive)
  v_year := split_part(v_month_key, '-', 1);
  v_m_idx := split_part(v_month_key, '-', 2)::integer;
  v_expected_label := v_month_names[v_m_idx] || ' ' || v_year;
  v_norm_input := lower(trim(COALESCE(p_confirm_label, '')));

  IF v_norm_input <> lower(v_expected_label) AND v_norm_input <> lower(v_month_key) THEN
    RAISE EXCEPTION 'Teks konfirmasi tidak cocok. Ketik persis: %', v_expected_label;
  END IF;

  -- 6. Hapus permanen (CASCADE ke products, cashflows, activity_logs bulan ini)
  DELETE FROM public.months
  WHERE id = p_month_id AND tenant_id = p_tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.owner_delete_month(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.owner_delete_month(uuid, uuid, text) TO authenticated;
