-- ==========================================================================
-- Stokar | Price Snapshot Engine (Kunci Harga Modal & Harga Jual per Transaksi)
-- Menambahkan omzet_terkunci dan modal_terkunci pada public.products sehingga
-- perubahan Harga Modal / Harga Jual di tengah bulan TIDAK mengubah perhitungan
-- Omzet, Modal, dan Laba dari transaksi yang sudah terjadi sebelumnya.
-- ==========================================================================

-- 1. Tambah kolom snapshot akumulasi terkunci pada public.products
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS omzet_terkunci bigint,
  ADD COLUMN IF NOT EXISTS modal_terkunci bigint;

-- 2. Backfill data produk lama yang belum memiliki nilai snapshot terkunci
UPDATE public.products
SET
  omzet_terkunci = COALESCE(omzet_terkunci, GREATEST(0, barang_laku::bigint * harga_jual::bigint)),
  modal_terkunci = COALESCE(modal_terkunci, GREATEST(0, barang_laku::bigint * harga_stor::bigint))
WHERE omzet_terkunci IS NULL OR modal_terkunci IS NULL;

-- 3. Kunci constraint NOT NULL, DEFAULT 0, dan CHECK >= 0
ALTER TABLE public.products
  ALTER COLUMN omzet_terkunci SET DEFAULT 0,
  ALTER COLUMN omzet_terkunci SET NOT NULL,
  ALTER COLUMN modal_terkunci SET DEFAULT 0,
  ALTER COLUMN modal_terkunci SET NOT NULL;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_omzet_terkunci_nonneg,
  ADD CONSTRAINT products_omzet_terkunci_nonneg CHECK (omzet_terkunci >= 0),
  DROP CONSTRAINT IF EXISTS products_modal_terkunci_nonneg,
  ADD CONSTRAINT products_modal_terkunci_nonneg CHECK (modal_terkunci >= 0);

-- 4. Perbarui RPC Super Admin admin_list_tenants agar membaca omzet_terkunci & modal_terkunci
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
    COALESCE((SELECT sum(p.omzet_terkunci) FROM public.products p WHERE p.tenant_id = t.id), 0)::bigint AS total_omzet,
    COALESCE((SELECT sum(p.modal_terkunci) FROM public.products p WHERE p.tenant_id = t.id), 0)::bigint AS total_stor
  FROM public.tenants t
  LEFT JOIN auth.users u ON u.id = t.owner_id
  ORDER BY t.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_tenants() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_tenants() TO authenticated;
