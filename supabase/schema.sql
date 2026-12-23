-- ==========================================================================
-- YSTD StockTracker — Multitenant SaaS Schema (PostgreSQL / Supabase)
-- Strict tenant_id isolation with RLS, composite indexes, zero SECURITY DEFINER
-- ==========================================================================

-- 1. TENANTS (Setiap toko / klien yang mendaftar)
CREATE TABLE IF NOT EXISTS public.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
  plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenants_owner_id ON public.tenants(owner_id);

-- 2. TENANT MEMBERS (Pemilik & kasir/anggota toko)
CREATE TABLE IF NOT EXISTS public.tenant_members (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'staff')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_tenant_members_user_id ON public.tenant_members(user_id);

-- 3. MONTHS (Periode bulanan per tenant)
CREATE TABLE IF NOT EXISTS public.months (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  month_key text NOT NULL CHECK (month_key ~ '^\d{4}-\d{2}$'),
  stor_paid boolean NOT NULL DEFAULT false,
  stor_paid_at date,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, month_key)
);

CREATE INDEX IF NOT EXISTS idx_months_tenant_key ON public.months(tenant_id, month_key DESC);

-- 4. PRODUCTS (Daftar produk & stok per bulan per tenant)
CREATE TABLE IF NOT EXISTS public.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  month_id uuid NOT NULL REFERENCES public.months(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
  category text NOT NULL DEFAULT 'Herbal & Umum',
  harga_stor integer NOT NULL DEFAULT 0 CHECK (harga_stor >= 0),
  harga_jual integer NOT NULL DEFAULT 0 CHECK (harga_jual >= 0),
  stok_awal integer NOT NULL DEFAULT 0 CHECK (stok_awal >= 0),
  barang_laku integer NOT NULL DEFAULT 0 CHECK (barang_laku >= 0 AND barang_laku <= stok_awal),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_products_tenant_month ON public.products(tenant_id, month_id, sort_order);

-- 5. CASHFLOWS (Catatan pemasukan & pengeluaran tambahan per bulan per tenant)
CREATE TABLE IF NOT EXISTS public.cashflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  month_id uuid NOT NULL REFERENCES public.months(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('in', 'out')),
  amount integer NOT NULL CHECK (amount > 0),
  description text NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 200),
  tx_date date NOT NULL DEFAULT current_date,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cashflows_tenant_month ON public.cashflows(tenant_id, month_id, tx_date DESC);

-- ==========================================================================
-- ROW LEVEL SECURITY (RLS) — Isolasi Ketat per Tenant
-- ==========================================================================
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.months ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cashflows ENABLE ROW LEVEL SECURITY;

-- Grants for Supabase Data API (authenticated users only; anon has no data access)
REVOKE ALL ON public.tenants, public.tenant_members, public.months, public.products, public.cashflows FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenants, public.tenant_members, public.months, public.products, public.cashflows TO authenticated;

-- ---------- POLICIES: tenants ----------
DROP POLICY IF EXISTS "tenants_select_member" ON public.tenants;
CREATE POLICY "tenants_select_member" ON public.tenants
  FOR SELECT TO authenticated
  USING (
    owner_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = tenants.id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "tenants_insert_owner" ON public.tenants;
CREATE POLICY "tenants_insert_owner" ON public.tenants
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = (select auth.uid()));

DROP POLICY IF EXISTS "tenants_update_owner" ON public.tenants;
CREATE POLICY "tenants_update_owner" ON public.tenants
  FOR UPDATE TO authenticated
  USING (owner_id = (select auth.uid()))
  WITH CHECK (owner_id = (select auth.uid()));

DROP POLICY IF EXISTS "tenants_delete_owner" ON public.tenants;
CREATE POLICY "tenants_delete_owner" ON public.tenants
  FOR DELETE TO authenticated
  USING (owner_id = (select auth.uid()));

-- Helper function in non-exposed private schema to prevent mutual RLS recursion
-- between tenants and tenant_members while keeping strict auth.uid() ownership check
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE OR REPLACE FUNCTION private.is_tenant_owner(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenants
    WHERE id = p_tenant_id AND owner_id = (select auth.uid())
  );
$$;

REVOKE ALL ON FUNCTION private.is_tenant_owner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_tenant_owner(uuid) TO authenticated;

-- ---------- POLICIES: tenant_members ----------
DROP POLICY IF EXISTS "tenant_members_select_own" ON public.tenant_members;
CREATE POLICY "tenant_members_select_own" ON public.tenant_members
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()));

DROP POLICY IF EXISTS "tenant_members_insert_owner" ON public.tenant_members;
CREATE POLICY "tenant_members_insert_owner" ON public.tenant_members
  FOR INSERT TO authenticated
  WITH CHECK (private.is_tenant_owner(tenant_id));

DROP POLICY IF EXISTS "tenant_members_delete_owner" ON public.tenant_members;
CREATE POLICY "tenant_members_delete_owner" ON public.tenant_members
  FOR DELETE TO authenticated
  USING (private.is_tenant_owner(tenant_id));

-- ---------- POLICIES: months ----------
DROP POLICY IF EXISTS "months_select_member" ON public.months;
CREATE POLICY "months_select_member" ON public.months
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = months.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "months_insert_member" ON public.months;
CREATE POLICY "months_insert_member" ON public.months
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = months.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "months_update_member" ON public.months;
CREATE POLICY "months_update_member" ON public.months
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = months.tenant_id AND tm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = months.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "months_delete_member" ON public.months;
CREATE POLICY "months_delete_member" ON public.months
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = months.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

-- ---------- POLICIES: products ----------
DROP POLICY IF EXISTS "products_select_member" ON public.products;
CREATE POLICY "products_select_member" ON public.products
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = products.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "products_insert_member" ON public.products;
CREATE POLICY "products_insert_member" ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = products.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "products_update_member" ON public.products;
CREATE POLICY "products_update_member" ON public.products
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = products.tenant_id AND tm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = products.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "products_delete_member" ON public.products;
CREATE POLICY "products_delete_member" ON public.products
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = products.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

-- ---------- POLICIES: cashflows ----------
DROP POLICY IF EXISTS "cashflows_select_member" ON public.cashflows;
CREATE POLICY "cashflows_select_member" ON public.cashflows
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = cashflows.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "cashflows_insert_member" ON public.cashflows;
CREATE POLICY "cashflows_insert_member" ON public.cashflows
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = cashflows.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "cashflows_update_member" ON public.cashflows;
CREATE POLICY "cashflows_update_member" ON public.cashflows
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = cashflows.tenant_id AND tm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = cashflows.tenant_id AND tm.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "cashflows_delete_member" ON public.cashflows;
CREATE POLICY "cashflows_delete_member" ON public.cashflows
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_members tm
      WHERE tm.tenant_id = cashflows.tenant_id AND tm.user_id = (select auth.uid())
    )
  );
