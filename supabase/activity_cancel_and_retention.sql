-- ==========================================================================
-- Stokar | Activity Cancel/Strikethrough, Restore, Strict Owner Delete & 1.5-Year Retention
-- 1. Tambah kolom status batal/coret pada public.activity_logs
-- 2. Retensi otomatis 1,5 tahun (18 bulan) via pg_cron (jika aktif) + trigger ringan
-- 3. RPC atomik public.toggle_cancel_activity(p_activity_id, p_cancel):
--    - Pemilik dapat membatalkan / memulihkan semua aktivitas di usahanya
--    - Staf HANYA dapat membatalkan / memulihkan aktivitas miliknya sendiri
--    - Staf tidak dapat memulihkan aktivitas yang dibatalkan oleh Pemilik
-- 4. RPC ketat public.owner_permanent_delete_activity(p_activity_id, p_confirm_word):
--    - Hanya Pemilik usaha yang dapat menghapus permanen log salah input (ketik HAPUS)
-- ==========================================================================

-- 1. Kolom status batal/coret pada public.activity_logs
ALTER TABLE public.activity_logs
  ADD COLUMN IF NOT EXISTS is_cancelled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by_id uuid,
  ADD COLUMN IF NOT EXISTS cancelled_by_role text CHECK (cancelled_by_role IN ('owner', 'staff')),
  ADD COLUMN IF NOT EXISTS cancelled_by_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS cancelled_by_email text NOT NULL DEFAULT '';

-- Migrasi otomatis jika ada marker status batal/pulih yang tersimpan sebelum SQL dijalankan
WITH latest_markers AS (
  SELECT DISTINCT ON (COALESCE(NULLIF(after_data->>'targetActivityId', '')::uuid, target_id))
    COALESCE(NULLIF(after_data->>'targetActivityId', '')::uuid, target_id) AS target_act_id,
    COALESCE((after_data->>'is_cancelled')::boolean, false) AS is_canc,
    NULLIF(after_data->>'cancelled_at', '')::timestamptz AS canc_at,
    NULLIF(after_data->>'cancelled_by_id', '')::uuid AS canc_by_id,
    CASE WHEN (after_data->>'cancelled_by_role') IN ('owner', 'staff') THEN (after_data->>'cancelled_by_role') ELSE NULL END AS canc_by_role,
    COALESCE(after_data->>'cancelled_by_name', '') AS canc_by_name,
    COALESCE(after_data->>'cancelled_by_email', '') AS canc_by_email,
    NULLIF(after_data->>'restoredTargetId', '')::uuid AS restored_tid
  FROM public.activity_logs
  WHERE title = '__ACT_CANCEL_STATE__'
  ORDER BY COALESCE(NULLIF(after_data->>'targetActivityId', '')::uuid, target_id), created_at DESC
)
UPDATE public.activity_logs al
SET
  is_cancelled = lm.is_canc,
  cancelled_at = CASE WHEN lm.is_canc THEN COALESCE(lm.canc_at, now()) ELSE NULL END,
  cancelled_by_id = CASE WHEN lm.is_canc THEN lm.canc_by_id ELSE NULL END,
  cancelled_by_role = CASE WHEN lm.is_canc THEN lm.canc_by_role ELSE NULL END,
  cancelled_by_name = CASE WHEN lm.is_canc THEN lm.canc_by_name ELSE '' END,
  cancelled_by_email = CASE WHEN lm.is_canc THEN lm.canc_by_email ELSE '' END,
  target_id = COALESCE(lm.restored_tid, al.target_id)
FROM latest_markers lm
WHERE al.id = lm.target_act_id;

DELETE FROM public.activity_logs
WHERE title = '__ACT_CANCEL_STATE__';

-- 2. Retensi otomatis 1,5 tahun (18 bulan)
DELETE FROM public.activity_logs
WHERE created_at < (now() - interval '18 months');

CREATE OR REPLACE FUNCTION private.prune_old_activity_logs()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.activity_logs
  WHERE tenant_id = NEW.tenant_id
    AND created_at < (now() - interval '18 months');
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.prune_old_activity_logs() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_activity_logs_retention_18m ON public.activity_logs;
CREATE TRIGGER trg_activity_logs_retention_18m
  AFTER INSERT ON public.activity_logs
  FOR EACH STATEMENT
  EXECUTE FUNCTION private.prune_old_activity_logs();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('stokar-activity-retention-18m')
    WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'stokar-activity-retention-18m');

    PERFORM cron.schedule(
      'stokar-activity-retention-18m',
      '15 3 * * *',
      $cron$DELETE FROM public.activity_logs WHERE created_at < (now() - interval '18 months')$cron$
    );
  END IF;
EXCEPTION WHEN OTHERS THEN
  -- Abaikan jika pg_cron belum diaktifkan; trigger trg_activity_logs_retention_18m sudah menjaga retensi 18 bulan
  NULL;
END $$;

-- 3. Helper internal atomik: terapkan revert (batal) atau re-apply (pulihkan) efek data suatu aktivitas
DROP FUNCTION IF EXISTS private.apply_activity_data_effect(public.activity_logs, boolean);
CREATE OR REPLACE FUNCTION private.apply_activity_data_effect(
  p_act public.activity_logs,
  p_revert boolean,
  p_force boolean DEFAULT false
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b jsonb := COALESCE(p_act.before_data, '{}'::jsonb);
  a jsonb := COALESCE(p_act.after_data, '{}'::jsonb);
  v_snap jsonb;
  v_pid uuid;
  v_cid uuid;
  v_mid uuid;
  v_dq integer;
  v_qty integer;
  v_awal integer;
  v_laku integer;
  v_next_awal integer;
  v_next_laku integer;
  v_omzet bigint;
  v_modal bigint;
  v_d_omzet bigint;
  v_d_modal bigint;
  v_next_omzet bigint;
  v_next_modal bigint;
  v_stor integer;
  v_jual integer;
  v_name text;
  v_cat text;
BEGIN
  IF p_act.action_type IN ('sale_add', 'sale_sub') THEN
    v_pid := COALESCE(
      p_act.target_id,
      NULLIF(b->>'productId', '')::uuid,
      NULLIF(a->>'productId', '')::uuid
    );
    IF v_pid IS NULL THEN
      RETURN;
    END IF;

    SELECT stok_awal, barang_laku, omzet_terkunci, modal_terkunci, harga_stor, harga_jual
    INTO v_awal, v_laku, v_omzet, v_modal, v_stor, v_jual
    FROM public.products
    WHERE id = v_pid AND tenant_id = p_act.tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      IF p_revert AND p_force THEN
        RETURN;
      END IF;
      RAISE EXCEPTION 'Produk terkait aktivitas ini sudah tidak ditemukan di daftar produk.';
    END IF;

    v_dq := COALESCE(p_act.qty_delta, 0);
    v_d_omzet := COALESCE(
      (a->>'deltaOmzet')::bigint,
      CASE WHEN p_act.amount_delta <> 0 THEN p_act.amount_delta::bigint ELSE NULL END,
      v_dq::bigint * COALESCE((a->>'snapUnitJual')::bigint, (a->>'jual')::bigint, (b->>'jual')::bigint, v_jual::bigint, 0)
    );
    v_d_modal := COALESCE(
      (a->>'deltaModal')::bigint,
      v_dq::bigint * COALESCE((a->>'snapUnitStor')::bigint, (a->>'stor')::bigint, (b->>'stor')::bigint, v_stor::bigint, 0)
    );

    IF p_revert THEN
      v_next_laku := v_laku - v_dq;
      IF v_next_laku < 0 THEN
        v_next_laku := 0;
      END IF;
      IF v_next_laku > v_awal THEN
        IF p_force THEN
          v_next_laku := v_awal;
        ELSE
          RAISE EXCEPTION 'Stok awal produk tidak mencukupi untuk membatalkan pengurangan ini.';
        END IF;
      END IF;
      v_next_omzet := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, v_omzet - v_d_omzet) END;
      v_next_modal := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, v_modal - v_d_modal) END;
    ELSE
      v_next_laku := v_laku + v_dq;
      IF v_next_laku > v_awal THEN
        RAISE EXCEPTION 'Sisa stok produk tidak mencukupi untuk memulihkan penjualan ini (sisa % pcs).', GREATEST(0, v_awal - v_laku);
      END IF;
      IF v_next_laku < 0 THEN
        v_next_laku := 0;
      END IF;
      v_next_omzet := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, v_omzet + v_d_omzet) END;
      v_next_modal := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, v_modal + v_d_modal) END;
    END IF;

    UPDATE public.products
    SET
      barang_laku = v_next_laku,
      omzet_terkunci = v_next_omzet,
      modal_terkunci = v_next_modal,
      last_accessed_at = now(),
      updated_at = now()
    WHERE id = v_pid AND tenant_id = p_act.tenant_id;

  ELSIF p_act.action_type = 'restock' THEN
    v_pid := COALESCE(
      p_act.target_id,
      NULLIF(b->>'productId', '')::uuid,
      NULLIF(a->>'productId', '')::uuid
    );
    IF v_pid IS NULL THEN
      RETURN;
    END IF;

    SELECT stok_awal, barang_laku
    INTO v_awal, v_laku
    FROM public.products
    WHERE id = v_pid AND tenant_id = p_act.tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      IF p_revert AND p_force THEN
        RETURN;
      END IF;
      RAISE EXCEPTION 'Produk terkait restock ini sudah tidak ditemukan.';
    END IF;

    v_qty := ABS(COALESCE(p_act.qty_delta, 0));
    IF p_revert THEN
      IF (v_awal - v_qty) < v_laku AND NOT p_force THEN
        RAISE EXCEPTION 'Restock tidak dapat dibatalkan karena stok tersebut sudah terjual.';
      END IF;
      v_next_awal := GREATEST(v_laku, v_awal - v_qty);
    ELSE
      v_next_awal := v_awal + v_qty;
    END IF;

    UPDATE public.products
    SET stok_awal = v_next_awal, last_accessed_at = now(), updated_at = now()
    WHERE id = v_pid AND tenant_id = p_act.tenant_id;

  ELSIF p_act.action_type = 'product_create' THEN
    v_pid := COALESCE(p_act.target_id, NULLIF(a->>'id', '')::uuid);
    IF v_pid IS NULL THEN
      RETURN;
    END IF;

    IF p_revert THEN
      DELETE FROM public.products
      WHERE id = v_pid AND tenant_id = p_act.tenant_id;
    ELSE
      v_mid := COALESCE(p_act.month_id, NULLIF(a->>'monthId', '')::uuid);
      v_name := trim(COALESCE(a->>'name', ''));
      IF v_mid IS NULL OR v_name = '' THEN
        RAISE EXCEPTION 'Data produk tidak lengkap untuk dipulihkan.';
      END IF;
      v_cat := COALESCE(NULLIF(trim(COALESCE(a->>'category', '')), ''), 'Umum');
      v_stor := GREATEST(0, COALESCE((a->>'stor')::integer, 0));
      v_jual := GREATEST(0, COALESCE((a->>'jual')::integer, 0));
      v_next_awal := GREATEST(0, COALESCE((a->>'stokAwal')::integer, 0));
      v_next_laku := LEAST(v_next_awal, GREATEST(0, COALESCE((a->>'laku')::integer, 0)));
      v_next_omzet := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, COALESCE((a->>'omzetTerkunci')::bigint, v_next_laku::bigint * v_jual::bigint)) END;
      v_next_modal := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, COALESCE((a->>'modalTerkunci')::bigint, v_next_laku::bigint * v_stor::bigint)) END;

      INSERT INTO public.products (
        id, tenant_id, month_id, name, category, harga_stor, harga_jual,
        stok_awal, barang_laku, omzet_terkunci, modal_terkunci, sort_order,
        last_accessed_at, updated_at
      ) VALUES (
        v_pid, p_act.tenant_id, v_mid, v_name, v_cat, v_stor, v_jual,
        v_next_awal, v_next_laku, v_next_omzet, v_next_modal, COALESCE((a->>'sortOrder')::integer, 0),
        now(), now()
      )
      ON CONFLICT (id) DO NOTHING;
    END IF;

  ELSIF p_act.action_type = 'product_delete' THEN
    v_pid := COALESCE(p_act.target_id, NULLIF(b->>'id', '')::uuid);
    IF v_pid IS NULL THEN
      RETURN;
    END IF;

    IF p_revert THEN
      v_mid := COALESCE(NULLIF(b->>'monthId', '')::uuid, p_act.month_id);
      v_name := trim(COALESCE(b->>'name', ''));
      IF v_mid IS NULL OR v_name = '' THEN
        RAISE EXCEPTION 'Data produk sebelum dihapus tidak lengkap.';
      END IF;
      v_cat := COALESCE(NULLIF(trim(COALESCE(b->>'category', '')), ''), 'Umum');
      v_stor := GREATEST(0, COALESCE((b->>'stor')::integer, 0));
      v_jual := GREATEST(0, COALESCE((b->>'jual')::integer, 0));
      v_next_awal := GREATEST(0, COALESCE((b->>'stokAwal')::integer, 0));
      v_next_laku := LEAST(v_next_awal, GREATEST(0, COALESCE((b->>'laku')::integer, 0)));
      v_next_omzet := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, COALESCE((b->>'omzetTerkunci')::bigint, v_next_laku::bigint * v_jual::bigint)) END;
      v_next_modal := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, COALESCE((b->>'modalTerkunci')::bigint, v_next_laku::bigint * v_stor::bigint)) END;

      INSERT INTO public.products (
        id, tenant_id, month_id, name, category, harga_stor, harga_jual,
        stok_awal, barang_laku, omzet_terkunci, modal_terkunci, sort_order,
        last_accessed_at, updated_at
      ) VALUES (
        v_pid, p_act.tenant_id, v_mid, v_name, v_cat, v_stor, v_jual,
        v_next_awal, v_next_laku, v_next_omzet, v_next_modal, COALESCE((b->>'sortOrder')::integer, 0),
        now(), now()
      )
      ON CONFLICT (id) DO NOTHING;
    ELSE
      DELETE FROM public.products
      WHERE id = v_pid AND tenant_id = p_act.tenant_id;
    END IF;

  ELSIF p_act.action_type = 'product_update' THEN
    v_pid := COALESCE(p_act.target_id, NULLIF(b->>'id', '')::uuid, NULLIF(a->>'id', '')::uuid);
    v_snap := CASE WHEN p_revert THEN b ELSE a END;
    v_name := trim(COALESCE(v_snap->>'name', ''));
    IF v_pid IS NULL OR v_name = '' THEN
      RETURN;
    END IF;

    v_cat := COALESCE(NULLIF(trim(COALESCE(v_snap->>'category', '')), ''), 'Umum');
    v_stor := GREATEST(0, COALESCE((v_snap->>'stor')::integer, 0));
    v_jual := GREATEST(0, COALESCE((v_snap->>'jual')::integer, 0));
    v_next_awal := GREATEST(0, COALESCE((v_snap->>'stokAwal')::integer, 0));
    v_next_laku := LEAST(v_next_awal, GREATEST(0, COALESCE((v_snap->>'laku')::integer, 0)));
    v_next_omzet := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, COALESCE((v_snap->>'omzetTerkunci')::bigint, v_next_laku::bigint * v_jual::bigint)) END;
    v_next_modal := CASE WHEN v_next_laku = 0 THEN 0 ELSE GREATEST(0, COALESCE((v_snap->>'modalTerkunci')::bigint, v_next_laku::bigint * v_stor::bigint)) END;

    UPDATE public.products
    SET
      name = v_name,
      category = v_cat,
      harga_stor = v_stor,
      harga_jual = v_jual,
      stok_awal = v_next_awal,
      barang_laku = v_next_laku,
      omzet_terkunci = v_next_omzet,
      modal_terkunci = v_next_modal,
      last_accessed_at = now(),
      updated_at = now()
    WHERE id = v_pid AND tenant_id = p_act.tenant_id;

  ELSIF p_act.action_type = 'cashflow_create' THEN
    v_cid := COALESCE(p_act.target_id, NULLIF(a->>'id', '')::uuid);
    IF v_cid IS NULL THEN
      RETURN;
    END IF;

    IF p_revert THEN
      DELETE FROM public.cashflows
      WHERE id = v_cid AND tenant_id = p_act.tenant_id;
    ELSE
      v_mid := p_act.month_id;
      IF v_mid IS NULL THEN
        RAISE EXCEPTION 'Periode bulan transaksi tidak ditemukan.';
      END IF;
      INSERT INTO public.cashflows (id, tenant_id, month_id, type, amount, description, tx_date)
      VALUES (
        v_cid,
        p_act.tenant_id,
        v_mid,
        CASE WHEN (a->>'type') = 'in' THEN 'in' ELSE 'out' END,
        GREATEST(1, COALESCE((a->>'amount')::integer, ABS(p_act.amount_delta), 1)),
        COALESCE(NULLIF(trim(COALESCE(a->>'desc', '')), ''), p_act.title),
        COALESCE(NULLIF(a->>'date', '')::date, p_act.tx_date, current_date)
      )
      ON CONFLICT (id) DO NOTHING;
    END IF;

  ELSIF p_act.action_type = 'cashflow_delete' THEN
    v_cid := COALESCE(p_act.target_id, NULLIF(b->>'id', '')::uuid);
    IF v_cid IS NULL THEN
      RETURN;
    END IF;

    IF p_revert THEN
      v_mid := COALESCE(NULLIF(b->>'monthId', '')::uuid, p_act.month_id);
      IF v_mid IS NULL THEN
        RAISE EXCEPTION 'Periode bulan transaksi tidak ditemukan.';
      END IF;
      INSERT INTO public.cashflows (id, tenant_id, month_id, type, amount, description, tx_date)
      VALUES (
        v_cid,
        p_act.tenant_id,
        v_mid,
        CASE WHEN (b->>'type') = 'in' THEN 'in' ELSE 'out' END,
        GREATEST(1, COALESCE((b->>'amount')::integer, ABS(p_act.amount_delta), 1)),
        COALESCE(NULLIF(trim(COALESCE(b->>'desc', '')), ''), 'Transaksi'),
        COALESCE(NULLIF(b->>'date', '')::date, p_act.tx_date, current_date)
      )
      ON CONFLICT (id) DO NOTHING;
    ELSE
      DELETE FROM public.cashflows
      WHERE id = v_cid AND tenant_id = p_act.tenant_id;
    END IF;

  ELSIF p_act.action_type = 'cashflow_update' THEN
    v_cid := COALESCE(p_act.target_id, NULLIF(b->>'id', '')::uuid, NULLIF(a->>'id', '')::uuid);
    v_snap := CASE WHEN p_revert THEN b ELSE a END;
    IF v_cid IS NULL OR COALESCE(trim(v_snap->>'desc'), '') = '' THEN
      RETURN;
    END IF;

    UPDATE public.cashflows
    SET
      type = CASE WHEN (v_snap->>'type') = 'in' THEN 'in' ELSE 'out' END,
      amount = GREATEST(1, COALESCE((v_snap->>'amount')::integer, 1)),
      description = trim(v_snap->>'desc'),
      tx_date = COALESCE(NULLIF(v_snap->>'date', '')::date, current_date)
    WHERE id = v_cid AND tenant_id = p_act.tenant_id;

  ELSIF p_act.action_type = 'stor_paid_toggle' THEN
    v_mid := COALESCE(p_act.month_id, p_act.target_id);
    v_snap := CASE WHEN p_revert THEN b ELSE a END;
    IF v_mid IS NOT NULL THEN
      UPDATE public.months
      SET
        stor_paid = COALESCE((v_snap->>'storPaid')::boolean, false),
        stor_paid_at = NULLIF(v_snap->>'storPaidAt', '')::date
      WHERE id = v_mid AND tenant_id = p_act.tenant_id;
    END IF;

  ELSIF p_act.action_type = 'store_rename' THEN
    v_snap := CASE WHEN p_revert THEN b ELSE a END;
    v_name := trim(COALESCE(v_snap->>'name', ''));
    IF v_name <> '' THEN
      UPDATE public.tenants
      SET name = v_name, updated_at = now()
      WHERE id = p_act.tenant_id;
    END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.apply_activity_data_effect(public.activity_logs, boolean, boolean) FROM PUBLIC;

-- 4. RPC Publik: Batalkan (Coret) atau Kembalikan (Pulihkan) Aktivitas (Pemilik & Staf sesuai haknya)
DROP FUNCTION IF EXISTS public.toggle_cancel_activity(uuid, boolean);
CREATE OR REPLACE FUNCTION public.toggle_cancel_activity(
  p_activity_id uuid,
  p_cancel boolean,
  p_force boolean DEFAULT false
)
RETURNS public.activity_logs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_act public.activity_logs;
  v_owner_id uuid;
  v_is_active boolean;
  v_caller_role text;
  v_caller_email text;
  v_caller_name text;
  v_updated public.activity_logs;
BEGIN
  v_uid := (select auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Silakan login terlebih dahulu.';
  END IF;

  SELECT * INTO v_act
  FROM public.activity_logs
  WHERE id = p_activity_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Riwayat aktivitas tidak ditemukan.';
  END IF;

  IF v_act.action_type IN ('month_create', 'month_delete') THEN
    RAISE EXCEPTION 'Aktivitas periode bulan tidak dapat dibatalkan. Gunakan menu Hapus Bulan.';
  END IF;

  IF NOT private.is_accepted_tenant_member(v_act.tenant_id) THEN
    RAISE EXCEPTION 'Akses ditolak.';
  END IF;

  SELECT owner_id, is_active
  INTO v_owner_id, v_is_active
  FROM public.tenants
  WHERE id = v_act.tenant_id;

  IF NOT COALESCE(v_is_active, false) THEN
    RAISE EXCEPTION 'Akses usaha sedang nonaktif.';
  END IF;

  v_caller_role := CASE WHEN v_uid = v_owner_id THEN 'owner' ELSE 'staff' END;

  IF v_caller_role = 'staff' THEN
    IF NOT private.is_effective_pro(v_act.tenant_id) THEN
      RAISE EXCEPTION 'Fitur Multi User terkunci pada Paket Free. Minta pemilik usaha Upgrade ke Pro.';
    END IF;

    IF v_act.actor_id IS DISTINCT FROM v_uid OR v_act.actor_role <> 'staff' THEN
      RAISE EXCEPTION 'Staf tidak dapat membatalkan atau memulihkan aktivitas milik pengguna lain.';
    END IF;

    IF NOT p_cancel AND v_act.cancelled_by_role = 'owner' THEN
      RAISE EXCEPTION 'Aktivitas yang dibatalkan oleh Pemilik hanya dapat dipulihkan oleh Pemilik.';
    END IF;
  ELSE
    IF NOT private.is_effective_pro(v_act.tenant_id) AND NOT private.is_primary_owned_tenant(v_act.tenant_id) THEN
      RAISE EXCEPTION 'Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses usaha ini.';
    END IF;
  END IF;

  -- Idempotent guard
  IF p_cancel AND v_act.is_cancelled THEN
    RETURN v_act;
  END IF;
  IF (NOT p_cancel) AND (NOT v_act.is_cancelled) THEN
    RETURN v_act;
  END IF;

  -- Terapkan perubahan efek data (p_revert = true saat batal, false saat pulihkan)
  PERFORM private.apply_activity_data_effect(v_act, p_cancel, COALESCE(p_force, false));

  IF p_cancel THEN
    SELECT
      COALESCE(u.email, ''),
      COALESCE(
        NULLIF(trim(COALESCE(u.raw_user_meta_data ->> 'full_name', '')), ''),
        NULLIF(trim(COALESCE(u.raw_user_meta_data ->> 'name', '')), ''),
        split_part(COALESCE(u.email, ''), '@', 1),
        'Pengguna'
      )
    INTO v_caller_email, v_caller_name
    FROM auth.users u
    WHERE u.id = v_uid;

    UPDATE public.activity_logs
    SET
      is_cancelled = true,
      cancelled_at = now(),
      cancelled_by_id = v_uid,
      cancelled_by_role = v_caller_role,
      cancelled_by_name = COALESCE(v_caller_name, 'Pengguna'),
      cancelled_by_email = COALESCE(v_caller_email, '')
    WHERE id = p_activity_id
    RETURNING * INTO v_updated;
  ELSE
    UPDATE public.activity_logs
    SET
      is_cancelled = false,
      cancelled_at = NULL,
      cancelled_by_id = NULL,
      cancelled_by_role = NULL,
      cancelled_by_name = '',
      cancelled_by_email = ''
    WHERE id = p_activity_id
    RETURNING * INTO v_updated;
  END IF;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.toggle_cancel_activity(uuid, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.toggle_cancel_activity(uuid, boolean, boolean) TO authenticated;

-- 5. RPC Publik Ketat: Hapus Permanen Log Salah Input (HANYA PEMILIK + Wajib Ketik HAPUS)
CREATE OR REPLACE FUNCTION public.owner_permanent_delete_activity(
  p_activity_id uuid,
  p_confirm_word text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_act public.activity_logs;
  v_owner_id uuid;
  v_is_active boolean;
BEGIN
  v_uid := (select auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Silakan login terlebih dahulu.';
  END IF;

  IF upper(trim(COALESCE(p_confirm_word, ''))) <> 'HAPUS' THEN
    RAISE EXCEPTION 'Konfirmasi tidak cocok. Ketik persis kata HAPUS untuk menghapus permanen.';
  END IF;

  SELECT * INTO v_act
  FROM public.activity_logs
  WHERE id = p_activity_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Riwayat aktivitas tidak ditemukan.';
  END IF;

  IF v_act.action_type IN ('month_create', 'month_delete') THEN
    RAISE EXCEPTION 'Aktivitas periode bulan tidak dapat dibatalkan. Gunakan menu Hapus Bulan.';
  END IF;

  SELECT owner_id, is_active
  INTO v_owner_id, v_is_active
  FROM public.tenants
  WHERE id = v_act.tenant_id;

  IF v_owner_id IS NULL OR v_owner_id <> v_uid THEN
    RAISE EXCEPTION 'Hanya Pemilik usaha yang berhak menghapus permanen riwayat aktivitas.';
  END IF;

  IF NOT COALESCE(v_is_active, false) THEN
    RAISE EXCEPTION 'Akses usaha sedang nonaktif.';
  END IF;

  IF NOT private.is_effective_pro(v_act.tenant_id) AND NOT private.is_primary_owned_tenant(v_act.tenant_id) THEN
    RAISE EXCEPTION 'Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses usaha ini.';
  END IF;

  -- Jika belum berstatus dibatalkan, kembalikan dulu efek datanya sebelum log dihapus permanen (mode Paksa Hapus aman jika produk/data sudah tidak ada)
  IF NOT v_act.is_cancelled AND v_act.action_type NOT IN ('product_delete', 'cashflow_delete') THEN
    BEGIN
      PERFORM private.apply_activity_data_effect(v_act, true, true);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  DELETE FROM public.activity_logs
  WHERE id = p_activity_id AND tenant_id = v_act.tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.owner_permanent_delete_activity(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.owner_permanent_delete_activity(uuid, text) TO authenticated;
