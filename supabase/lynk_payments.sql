-- ==========================================================================
-- Stokar | Sistem Pembayaran Otomatis Lynk.id (Idempotent + Auto-Claim Pro)
-- 1. Tabel public.payment_orders untuk mencatat seluruh transaksi webhook Lynk.id
-- 2. private.process_lynk_payment() dipanggil khusus Edge Function (service_role)
--    untuk mengaktifkan / memperpanjang paket Pro secara otomatis + idempotent
-- 3. Trigger auto-claim jika user bayar di Lynk.id sebelum daftar/buat toko
-- 4. RPC public.superadmin_list_payments() untuk audit di panel Super Admin
-- ==========================================================================

CREATE TABLE IF NOT EXISTS public.payment_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL DEFAULT 'lynk',
  ref_id text NOT NULL UNIQUE,
  message_id text NOT NULL DEFAULT '',
  customer_email text NOT NULL,
  customer_name text NOT NULL DEFAULT '',
  customer_phone text NOT NULL DEFAULT '',
  item_title text NOT NULL DEFAULT '',
  grand_total integer NOT NULL DEFAULT 0,
  plan_cycle text NOT NULL CHECK (plan_cycle IN ('monthly', 'yearly')),
  days_granted integer NOT NULL CHECK (days_granted > 0),
  status text NOT NULL DEFAULT 'pending_user' CHECK (status IN ('activated', 'pending_user', 'ignored')),
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  activated_at timestamptz,
  raw_payload jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_orders_email_status
  ON public.payment_orders (lower(customer_email), status);

CREATE INDEX IF NOT EXISTS idx_payment_orders_created_at
  ON public.payment_orders (created_at DESC);

ALTER TABLE public.payment_orders ENABLE ROW LEVEL SECURITY;

-- Tutup akses langsung dari klien publik; hanya service_role & RPC Super Admin
REVOKE ALL ON public.payment_orders FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.payment_orders TO service_role;

-- 2. Fungsi server-side aktivasi otomatis dari webhook Lynk.id (idempotent per ref_id)
CREATE OR REPLACE FUNCTION public.process_lynk_payment(
  p_ref_id text,
  p_message_id text,
  p_customer_email text,
  p_customer_name text,
  p_customer_phone text,
  p_item_title text,
  p_grand_total integer,
  p_plan_cycle text,
  p_days_granted integer,
  p_raw_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean_ref text;
  v_clean_email text;
  v_existing_status text;
  v_user_id uuid;
  v_first_tenant_id uuid;
  v_new_expiry date;
BEGIN
  v_clean_ref := trim(COALESCE(p_ref_id, ''));
  v_clean_email := lower(trim(COALESCE(p_customer_email, '')));

  IF v_clean_ref = '' OR v_clean_email = '' THEN
    RAISE EXCEPTION 'ref_id dan customer_email wajib diisi.';
  END IF;

  -- Idempotency check: jika ref_id sudah pernah diproses, jangan gandakan durasi Pro
  SELECT status INTO v_existing_status
  FROM public.payment_orders
  WHERE ref_id = v_clean_ref;

  IF v_existing_status IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'status', v_existing_status,
      'ref_id', v_clean_ref
    );
  END IF;

  -- Cari akun user berdasarkan email login (case-insensitive)
  SELECT id INTO v_user_id
  FROM auth.users
  WHERE lower(email) = v_clean_email
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_user_id IS NOT NULL THEN
    SELECT id INTO v_first_tenant_id
    FROM public.tenants
    WHERE owner_id = v_user_id
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  IF v_user_id IS NOT NULL AND v_first_tenant_id IS NOT NULL THEN
    -- Aktifkan / perpanjang Pro pada seluruh toko milik user ini (akumulatif jika masih aktif)
    UPDATE public.tenants
    SET
      plan = 'pro',
      is_active = true,
      plan_expires_at = GREATEST(
        COALESCE(CASE WHEN plan = 'pro' THEN plan_expires_at ELSE NULL END, current_date),
        current_date
      ) + p_days_granted,
      updated_at = now()
    WHERE owner_id = v_user_id;

    SELECT plan_expires_at INTO v_new_expiry
    FROM public.tenants
    WHERE id = v_first_tenant_id;

    INSERT INTO public.payment_orders (
      provider, ref_id, message_id, customer_email, customer_name, customer_phone,
      item_title, grand_total, plan_cycle, days_granted, status,
      user_id, tenant_id, activated_at, raw_payload
    ) VALUES (
      'lynk', v_clean_ref, COALESCE(p_message_id, ''), v_clean_email,
      COALESCE(p_customer_name, ''), COALESCE(p_customer_phone, ''),
      COALESCE(p_item_title, ''), COALESCE(p_grand_total, 0),
      p_plan_cycle, p_days_granted, 'activated',
      v_user_id, v_first_tenant_id, now(), p_raw_payload
    );

    RETURN jsonb_build_object(
      'ok', true,
      'duplicate', false,
      'status', 'activated',
      'ref_id', v_clean_ref,
      'tenant_id', v_first_tenant_id,
      'plan_expires_at', v_new_expiry,
      'days_granted', p_days_granted
    );
  END IF;

  -- Jika pembeli belum membuat toko di Stokar, simpan sebagai pending_user (auto-claim saat buat toko)
  INSERT INTO public.payment_orders (
    provider, ref_id, message_id, customer_email, customer_name, customer_phone,
    item_title, grand_total, plan_cycle, days_granted, status,
    user_id, tenant_id, activated_at, raw_payload
  ) VALUES (
    'lynk', v_clean_ref, COALESCE(p_message_id, ''), v_clean_email,
    COALESCE(p_customer_name, ''), COALESCE(p_customer_phone, ''),
    COALESCE(p_item_title, ''), COALESCE(p_grand_total, 0),
    p_plan_cycle, p_days_granted, 'pending_user',
    v_user_id, NULL, NULL, p_raw_payload
  );

  RETURN jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'status', 'pending_user',
    'ref_id', v_clean_ref,
    'days_granted', p_days_granted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_lynk_payment(text, text, text, text, text, text, integer, text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_lynk_payment(text, text, text, text, text, text, integer, text, integer, jsonb) TO service_role;

-- 3. Trigger Auto-Claim: Jika user bayar dulu di Lynk.id lalu baru buat toko pertama di Stokar
CREATE OR REPLACE FUNCTION private.claim_pending_lynk_payments()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email text;
  v_total_days integer;
BEGIN
  SELECT lower(email) INTO v_email
  FROM auth.users
  WHERE id = NEW.owner_id;

  IF v_email IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(SUM(days_granted), 0)
  INTO v_total_days
  FROM public.payment_orders
  WHERE lower(customer_email) = v_email
    AND status = 'pending_user';

  IF v_total_days > 0 THEN
    UPDATE public.tenants
    SET
      plan = 'pro',
      is_active = true,
      plan_expires_at = GREATEST(
        COALESCE(CASE WHEN plan = 'pro' THEN plan_expires_at ELSE NULL END, current_date),
        current_date
      ) + v_total_days,
      updated_at = now()
    WHERE id = NEW.id;

    UPDATE public.payment_orders
    SET
      status = 'activated',
      user_id = NEW.owner_id,
      tenant_id = NEW.id,
      activated_at = now()
    WHERE lower(customer_email) = v_email
      AND status = 'pending_user';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tenants_claim_pending_payments ON public.tenants;
CREATE TRIGGER trg_tenants_claim_pending_payments
  AFTER INSERT ON public.tenants
  FOR EACH ROW
  EXECUTE FUNCTION private.claim_pending_lynk_payments();

-- 4. RPC Super Admin untuk melihat riwayat pembayaran Lynk.id
CREATE OR REPLACE FUNCTION public.superadmin_list_payments()
RETURNS TABLE (
  id uuid,
  ref_id text,
  customer_email text,
  customer_name text,
  item_title text,
  grand_total integer,
  plan_cycle text,
  days_granted integer,
  status text,
  activated_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT private.is_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: khusus Super Admin.';
  END IF;

  RETURN QUERY
  SELECT
    po.id, po.ref_id, po.customer_email, po.customer_name, po.item_title,
    po.grand_total, po.plan_cycle, po.days_granted, po.status,
    po.activated_at, po.created_at
  FROM public.payment_orders po
  ORDER BY po.created_at DESC
  LIMIT 100;
END;
$$;

REVOKE ALL ON FUNCTION public.superadmin_list_payments() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.superadmin_list_payments() TO authenticated;
