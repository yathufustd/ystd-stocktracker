-- ==========================================================================
-- Stokar | High-Security Owner Delete Store RPC (PostgreSQL / Supabase)
-- Syarat wajib di sisi server:
-- 1. Pemanggil adalah pemilik (owner_id = auth.uid()) toko tersebut
-- 2. Pemilik memiliki LEBIH DARI 1 toko pribadi (owned_count >= 2)
-- 3. Pemilik baru saja melakukan re-autentikasi Google Credentials /
--    kata sandi email dalam 5 menit terakhir (auth.users.last_sign_in_at)
-- 4. Nama toko yang diketik persis sama dengan nama toko yang akan dihapus
-- ==========================================================================

CREATE OR REPLACE FUNCTION public.owner_delete_store(
  p_tenant_id uuid,
  p_confirm_name text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_owner_id uuid;
  v_tenant_name text;
  v_owned_count integer;
  v_last_sign_in timestamptz;
BEGIN
  v_uid := (select auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Silakan login terlebih dahulu.';
  END IF;

  -- 1. Pastikan toko ada dan milik user yang sedang login
  SELECT owner_id, name
  INTO v_owner_id, v_tenant_name
  FROM public.tenants
  WHERE id = p_tenant_id;

  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'Toko tidak ditemukan.';
  END IF;

  IF v_owner_id <> v_uid THEN
    RAISE EXCEPTION 'Hanya pemilik toko yang berhak menghapus toko ini.';
  END IF;

  -- 2. Wajib memiliki lebih dari 1 toko pribadi
  SELECT count(*)
  INTO v_owned_count
  FROM public.tenants
  WHERE owner_id = v_uid;

  IF v_owned_count < 2 THEN
    RAISE EXCEPTION 'Hapus toko hanya tersedia jika Anda memiliki lebih dari 1 toko pribadi.';
  END IF;

  -- 3. Verifikasi tingkat tinggi: wajib re-autentikasi (Google / kata sandi) <= 5 menit terakhir
  SELECT last_sign_in_at
  INTO v_last_sign_in
  FROM auth.users
  WHERE id = v_uid;

  IF v_last_sign_in IS NULL OR v_last_sign_in < (now() - interval '5 minutes') THEN
    RAISE EXCEPTION 'Verifikasi ulang Google Credentials / kata sandi email diperlukan sebelum menghapus toko.';
  END IF;

  -- 4. Verifikasi ketik ulang nama toko persis sama
  IF lower(trim(COALESCE(p_confirm_name, ''))) <> lower(trim(v_tenant_name)) THEN
    RAISE EXCEPTION 'Nama toko konfirmasi tidak cocok.';
  END IF;

  -- 5. Hapus toko permanen (CASCADE ke tenant_members, months, products, cashflows)
  DELETE FROM public.tenants
  WHERE id = p_tenant_id AND owner_id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.owner_delete_store(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.owner_delete_store(uuid, text) TO authenticated;
