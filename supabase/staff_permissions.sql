-- ==========================================================================
-- YSTD StockTracker | Pembatasan Hak Akses User / Pengelola (Staff) vs Pemilik
-- Pemilik (owner) = Full Akses
-- User / Pengelola (staff) = Operasional Harian (lihat, tambah/edit produk,
--   catat barang laku, catat arus kas), TIDAK bisa hapus produk/kas,
--   TIDAK bisa tutup bulan/ubah status setor, TIDAK bisa ubah nama toko/user.
-- Jalankan file ini di Supabase SQL Editor.
-- ==========================================================================

-- 1. Produk: hanya Pemilik yang boleh DELETE
DROP POLICY IF EXISTS "products_delete_member" ON public.products;
CREATE POLICY "products_delete_owner" ON public.products
  FOR DELETE TO authenticated
  USING (private.is_tenant_owner(tenant_id));

-- 2. Arus Kas: hanya Pemilik yang boleh UPDATE / DELETE
DROP POLICY IF EXISTS "cashflows_update_member" ON public.cashflows;
CREATE POLICY "cashflows_update_owner" ON public.cashflows
  FOR UPDATE TO authenticated
  USING (private.is_tenant_owner(tenant_id))
  WITH CHECK (private.is_tenant_owner(tenant_id));

DROP POLICY IF EXISTS "cashflows_delete_member" ON public.cashflows;
CREATE POLICY "cashflows_delete_owner" ON public.cashflows
  FOR DELETE TO authenticated
  USING (private.is_tenant_owner(tenant_id));

-- 3. Bulan / Tutup Buku & Status Setor: hanya Pemilik yang boleh INSERT / UPDATE / DELETE
DROP POLICY IF EXISTS "months_insert_member" ON public.months;
CREATE POLICY "months_insert_owner" ON public.months
  FOR INSERT TO authenticated
  WITH CHECK (private.is_tenant_owner(tenant_id));

DROP POLICY IF EXISTS "months_update_member" ON public.months;
CREATE POLICY "months_update_owner" ON public.months
  FOR UPDATE TO authenticated
  USING (private.is_tenant_owner(tenant_id))
  WITH CHECK (private.is_tenant_owner(tenant_id));

DROP POLICY IF EXISTS "months_delete_member" ON public.months;
CREATE POLICY "months_delete_owner" ON public.months
  FOR DELETE TO authenticated
  USING (private.is_tenant_owner(tenant_id));
