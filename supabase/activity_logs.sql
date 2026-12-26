-- ==========================================================================
-- Stokar | Store Activity History (Revertible Audit Log) & Daily Sales Basis
-- Mencatat seluruh aktivitas penting toko (laku +/-, restock, tambah/ubah/
-- hapus produk, tambah/ubah/hapus transaksi, status setor, ganti nama toko)
-- lengkap dengan akun pelaku, waktu, serta snapshot before/after untuk
-- mengembalikan kondisi semula saat riwayat dihapus oleh Pemilik.
-- ==========================================================================

CREATE TABLE IF NOT EXISTS public.activity_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  month_id uuid REFERENCES public.months(id) ON DELETE CASCADE,
  action_type text NOT NULL CHECK (action_type IN (
    'sale_add', 'sale_sub', 'restock',
    'product_create', 'product_update', 'product_delete',
    'cashflow_create', 'cashflow_update', 'cashflow_delete',
    'stor_paid_toggle', 'store_rename'
  )),
  category text NOT NULL DEFAULT 'lainnya' CHECK (category IN ('stok', 'transaksi', 'lainnya')),
  target_id uuid,
  title text NOT NULL,
  detail text NOT NULL DEFAULT '',
  amount_delta integer NOT NULL DEFAULT 0,
  qty_delta integer NOT NULL DEFAULT 0,
  before_data jsonb,
  after_data jsonb,
  actor_id uuid DEFAULT auth.uid(),
  actor_email text NOT NULL DEFAULT '',
  actor_name text NOT NULL DEFAULT '',
  tx_date date NOT NULL DEFAULT current_date,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant_created
  ON public.activity_logs(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant_month_date
  ON public.activity_logs(tenant_id, month_id, tx_date DESC);

ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.activity_logs FROM anon;
GRANT SELECT, INSERT, DELETE ON public.activity_logs TO authenticated;

DROP POLICY IF EXISTS "activity_logs_select_member" ON public.activity_logs;
CREATE POLICY "activity_logs_select_member" ON public.activity_logs
  FOR SELECT TO authenticated
  USING (private.is_accepted_tenant_member(tenant_id));

DROP POLICY IF EXISTS "activity_logs_insert_member" ON public.activity_logs;
CREATE POLICY "activity_logs_insert_member" ON public.activity_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    private.is_accepted_tenant_member(tenant_id)
    AND actor_id = (select auth.uid())
  );

DROP POLICY IF EXISTS "activity_logs_delete_owner" ON public.activity_logs;
CREATE POLICY "activity_logs_delete_owner" ON public.activity_logs
  FOR DELETE TO authenticated
  USING (private.is_tenant_owner(tenant_id));

DROP TRIGGER IF EXISTS trg_activity_logs_active_write ON public.activity_logs;
CREATE TRIGGER trg_activity_logs_active_write
  BEFORE INSERT OR DELETE ON public.activity_logs
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_tenant_active_write();
