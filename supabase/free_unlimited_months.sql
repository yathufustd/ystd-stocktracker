-- ==========================================================================
-- Stokar | Mulai Bulan Baru & Hasil Rekap Tersedia di Semua Paket (Free & Pro)
-- Menghapus batas 2 bulan pada Free, tetap menjaga proteksi status aktif toko
-- serta masa aktif langganan Pro. Unduh Laporan (Excel & PDF) tetap khusus Pro.
-- ==========================================================================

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

  RETURN NEW;
END;
$$;
