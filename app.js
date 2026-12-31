/* ==========================================================================
   Stokar (Catat & Profit) | Multitenant SaaS Engine (Supabase)
   Ultra-lightweight Vanilla JS, Optimistic UI, Strict Tenant Isolation
   ========================================================================== */

(() => {
  'use strict';

  const THEME_KEY = 'stokar_theme_v2';
  const SIDEBAR_KEY = 'ystd_sidebar_collapsed_v1';

  const MONTH_NAMES = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];

  // Batas Paket Free (Lifetime) vs Pro
  const PLAN_LIMITS = {
    free: { maxProducts: 10, maxMonths: Infinity, maxUsers: 1, maxStores: 1 },
    pro:  { maxProducts: Infinity, maxMonths: Infinity, maxUsers: 3, maxStores: 3 }
  };

  // Runtime State
  let sb = null;                  // Supabase client
  let currentUser = null;         // Supabase auth user
  let userMemberships = [];       // Accepted stores user owns or manages as staff
  let pendingInvites = [];        // Pending staff invitations awaiting accept/decline
  let activeTenant = null;        // { id, name, plan, is_active, plan_expires_at, created_at }
  let activeRole = 'owner';       // 'owner' | 'staff'
  let tenantMembers = [];
  let state = null;               // { storeName, activeMonth, months: { 'YYYY-MM': { id, products, cashflows, storPaid, storPaidAt } } }
  let activeTab = 'dashboard';
  let dashboardCategory = 'all';
  let stockViewMode = 'cards';
  let cashFilter = 'all';
  let activityPage = 1;
  const ACTIVITY_PAGE_SIZE = 10;
  let recapMode = 'monthly';      // 'daily' | 'monthly' | 'yearly'
  let recapDate = todayISO();     // 'YYYY-MM-DD'
  let recapYear = String(new Date().getFullYear());
  let toastTimer = null;
  let lastDeletedProduct = null;
  let lastDeletedCashflow = null;
  let pendingStepConfirm = null;
  let pendingCustomConfirm = null;
  let deferredInstallPrompt = null;
  let workspaceLoadInFlight = false;
  let tourActive = false;
  let tourStepIdx = 0;
  let introSlideIdx = 0;
  let introTouchStartX = 0;
  let introImagesHydrated = false;
  const INTRO_SEEN_KEY = 'stokar_intro_seen_v3';
  const TOUR_KEY_PREFIX = 'ystd_tour_done_v2_';
  const PWA_PROMPTED_PREFIX = 'ystd_pwa_prompted_v1_';
  const MONTH_REMINDER_DISMISS_KEY = 'ystd_month_rem_dismiss_';
  const ACTIVE_TENANT_KEY_PREFIX = 'stokar_active_tenant_v1_';
  const PENDING_DEL_STORE_KEY = 'stokar_pending_del_store_v1';
  let ownerDeleteState = null; // { tenantId, tenantName, verified }
  let deleteMonthTimer = null;
  let deleteMonthCountdown = 0;
  let deleteMonthUnlockedSig = '';
  let newMonthPickerYear = new Date().getFullYear();
  let newMonthPickerSelected = currentMonthKey();
  let awaitingPaymentRefresh = false;
  let sharedRealtimeChannel = null;
  let sharedRealtimeTenantId = null;
  let sharedSyncInFlight = false;
  let lastSharedSyncAt = 0;
  let sharedSyncDebounceTimer = null;
  const soldSyncTimers = new Map();
  const pendingSoldUpdates = new Map();
  const CACHE_PREFIX = 'stokar_ws_cache_v5_';
  const NOTIF_DISMISS_PREFIX = 'stokar_notif_dismiss_v1_';
  let dragSuppressClickUntil = 0;

  function eighteenMonthsAgoISO() {
    const d = new Date();
    d.setMonth(d.getMonth() - 18);
    return d.toISOString();
  }

  function capitalizeEachWord(str) {
    return String(str || '').replace(/(^|\s)([a-z\u00C0-\u024F])/g, (m, sp, ch) => sp + ch.toUpperCase());
  }

  function applyLiveTitleCaseInput(el) {
    if (!el) return;
    const prev = el.value;
    const next = capitalizeEachWord(prev);
    if (next !== prev) {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      el.value = next;
      try {
        if (start !== null && end !== null) el.setSelectionRange(start, end);
      } catch { /* ignore */ }
    }
  }

  function formatDateID(iso) {
    if (!iso) return '-';
    try {
      const str = String(iso);
      const d = /^\d{4}-\d{2}-\d{2}$/.test(str) ? new Date(str + 'T00:00:00') : new Date(str);
      if (isNaN(d.getTime())) return str;
      return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch {
      return String(iso);
    }
  }

  function formatDateTimeShortID(iso) {
    if (!iso) return '-';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      const dStr = d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
      const tStr = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).replace('.', ':');
      return `${dStr}, ${tStr}`;
    } catch {
      return String(iso);
    }
  }

  function formatShortDayID(isoDate) {
    if (!isoDate) return '-';
    try {
      const d = new Date(isoDate + 'T00:00:00');
      if (isNaN(d.getTime())) return isoDate;
      return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
    } catch {
      return isoDate;
    }
  }

  function getActorMeta() {
    const email = currentUser?.email || '';
    const name = (currentUser?.user_metadata?.full_name || currentUser?.user_metadata?.name || '').trim()
      || (email ? email.split('@')[0] : '')
      || 'Pengguna';
    return { id: currentUser?.id || null, email, name };
  }

  function getMonthKeyById(monthId) {
    if (!state || !state.months || !monthId) return null;
    for (const [k, m] of Object.entries(state.months)) {
      if (m && m.id === monthId) return k;
    }
    return null;
  }

  function recordActivity({
    monthId = null,
    actionType,
    category = 'lainnya',
    targetId = null,
    title,
    detail = '',
    amountDelta = 0,
    qtyDelta = 0,
    beforeData = null,
    afterData = null,
    txDate = todayISO()
  }) {
    if (!sb || !activeTenant || !currentUser || !state || !actionType || !title) return;
    if (!Array.isArray(state.activities)) state.activities = [];
    const actor = getActorMeta();
    const roleVal = activeRole === 'staff' ? 'staff' : 'owner';
    const tempId = 'tmp_' + uid();
    const nowIso = new Date().toISOString();
    const entry = {
      id: tempId,
      month_id: monthId || null,
      action_type: actionType,
      category,
      target_id: targetId || null,
      title,
      detail: detail || '',
      amount_delta: Math.round(Number(amountDelta) || 0),
      qty_delta: Math.round(Number(qtyDelta) || 0),
      before_data: beforeData || null,
      after_data: afterData || null,
      actor_id: actor.id,
      actor_email: actor.email,
      actor_name: actor.name,
      actor_role: roleVal,
      is_cancelled: false,
      cancelled_at: null,
      cancelled_by_id: null,
      cancelled_by_role: null,
      cancelled_by_name: '',
      cancelled_by_email: '',
      tx_date: txDate || todayISO(),
      created_at: nowIso
    };

    state.activities.unshift(entry);
    activityPage = 1;
    if (state.activities.length > 500) state.activities.length = 500;
    saveWorkspaceCache();

    const syncPromise = sb.from('activity_logs')
      .insert({
        tenant_id: activeTenant.id,
        month_id: entry.month_id,
        action_type: entry.action_type,
        category: entry.category,
        target_id: entry.target_id,
        title: entry.title,
        detail: entry.detail,
        amount_delta: entry.amount_delta,
        qty_delta: entry.qty_delta,
        before_data: entry.before_data,
        after_data: entry.after_data,
        actor_id: entry.actor_id,
        actor_email: entry.actor_email,
        actor_name: entry.actor_name,
        actor_role: roleVal,
        tx_date: entry.tx_date
      })
      .select('id, created_at')
      .single()
      .then(({ data, error }) => {
        if (!error && data) {
          const item = (state?.activities || []).find((a) => a.id === tempId);
          if (item) {
            item.id = data.id;
            if (data.created_at) item.created_at = data.created_at;
            saveWorkspaceCache();
            const btn = document.querySelector(`[data-cancel-activity="${tempId}"]`);
            if (btn) btn.dataset.cancelActivity = data.id;
            const delBtn = document.querySelector(`[data-hard-delete-activity="${tempId}"]`);
            if (delBtn) delBtn.dataset.hardDeleteActivity = data.id;
            const invBtn = document.querySelector(`[data-download-invoice="${tempId}"]`);
            if (invBtn) invBtn.dataset.downloadInvoice = data.id;
          }
        }
      });
    Object.defineProperty(entry, '_syncPromise', { value: syncPromise, configurable: true });
  }

  const ACT_CANCEL_MAP_PREFIX = 'stokar_act_cancel_v1_';

  function readLocalActivityCancelMap(tenantId) {
    if (!tenantId) return {};
    try {
      const raw = localStorage.getItem(ACT_CANCEL_MAP_PREFIX + tenantId);
      const parsed = raw ? JSON.parse(raw) : null;
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeLocalActivityCancelState(tenantId, actId, meta) {
    if (!tenantId || !actId) return;
    try {
      const map = readLocalActivityCancelMap(tenantId);
      if (meta === null) {
        delete map[actId];
      } else {
        map[actId] = meta;
      }
      const keys = Object.keys(map);
      if (keys.length > 600) {
        keys
          .sort((ka, kb) => String(map[ka]?.state_updated_at || '').localeCompare(String(map[kb]?.state_updated_at || '')))
          .slice(0, keys.length - 600)
          .forEach((k) => { delete map[k]; });
      }
      localStorage.setItem(ACT_CANCEL_MAP_PREFIX + tenantId, JSON.stringify(map));
    } catch { /* ignore storage quota */ }
  }

  function isSystemCancelStateRow(row) {
    if (!row) return false;
    return row.title === '__ACT_CANCEL_STATE__' || Boolean(row.after_data && row.after_data.__sysCancelState);
  }

  function normalizeActivityLogs(rawRows, tenantId) {
    if (!Array.isArray(rawRows)) return [];
    const cloudMarkers = new Map();
    const realRows = [];

    for (const row of rawRows) {
      if (!row) continue;
      if (isSystemCancelStateRow(row)) {
        const info = row.after_data || {};
        const targetId = info.targetActivityId || row.target_id;
        if (targetId && !cloudMarkers.has(targetId)) {
          cloudMarkers.set(targetId, {
            is_cancelled: Boolean(info.is_cancelled),
            cancelled_at: info.is_cancelled ? (info.cancelled_at || row.created_at || null) : null,
            cancelled_by_id: info.is_cancelled ? (info.cancelled_by_id || row.actor_id || null) : null,
            cancelled_by_role: info.is_cancelled ? (info.cancelled_by_role || row.actor_role || 'owner') : null,
            cancelled_by_name: info.is_cancelled ? (info.cancelled_by_name || row.actor_name || '') : '',
            cancelled_by_email: info.is_cancelled ? (info.cancelled_by_email || row.actor_email || '') : '',
            restoredTargetId: info.restoredTargetId || null,
            state_updated_at: info.state_updated_at || row.created_at || ''
          });
        }
        continue;
      }
      realRows.push({ ...row });
    }

    const localMap = readLocalActivityCancelMap(tenantId);
    let localDirty = false;

    for (const act of realRows) {
      const hasNativeCol = Object.prototype.hasOwnProperty.call(act, 'is_cancelled');
      const marker = cloudMarkers.get(act.id) || null;
      const local = localMap[act.id] || null;

      let chosen = null;
      if (marker && local) {
        const mTime = String(marker.state_updated_at || '');
        const lTime = String(local.state_updated_at || '');
        if (mTime >= lTime) {
          chosen = marker;
          if (local.is_cancelled !== marker.is_cancelled || lTime !== mTime) {
            localMap[act.id] = marker;
            localDirty = true;
          }
        } else {
          chosen = local;
        }
      } else if (marker) {
        if (!hasNativeCol || (!act.is_cancelled && !act.cancelled_at)) {
          chosen = marker;
          localMap[act.id] = marker;
          localDirty = true;
        }
      } else if (local) {
        if (!hasNativeCol) {
          chosen = local;
        } else {
          const nativeTime = String(act.cancelled_at || '');
          const lTime = String(local.state_updated_at || '');
          if (!nativeTime || lTime >= nativeTime) {
            chosen = local;
          }
        }
      }

      if (chosen) {
        act.is_cancelled = Boolean(chosen.is_cancelled);
        act.cancelled_at = chosen.is_cancelled ? (chosen.cancelled_at || null) : null;
        act.cancelled_by_id = chosen.is_cancelled ? (chosen.cancelled_by_id || null) : null;
        act.cancelled_by_role = chosen.is_cancelled ? (chosen.cancelled_by_role || null) : null;
        act.cancelled_by_name = chosen.is_cancelled ? (chosen.cancelled_by_name || '') : '';
        act.cancelled_by_email = chosen.is_cancelled ? (chosen.cancelled_by_email || '') : '';
        if (chosen.restoredTargetId) {
          act.target_id = chosen.restoredTargetId;
        }
      } else {
        act.is_cancelled = Boolean(act.is_cancelled);
      }
    }

    if (localDirty && tenantId) {
      try { localStorage.setItem(ACT_CANCEL_MAP_PREFIX + tenantId, JSON.stringify(localMap)); } catch { /* ignore */ }
    }

    return realRows.slice(0, 500);
  }

  function unsubscribeSharedRealtime() {
    clearTimeout(sharedSyncDebounceTimer);
    sharedSyncDebounceTimer = null;
    if (sharedRealtimeChannel && sb) {
      try { sb.removeChannel(sharedRealtimeChannel); } catch { /* ignore */ }
    }
    sharedRealtimeChannel = null;
    sharedRealtimeTenantId = null;
  }

  function scheduleSharedStoreSync() {
    clearTimeout(sharedSyncDebounceTimer);
    sharedSyncDebounceTimer = setTimeout(() => {
      refreshSharedStoreData(true);
    }, 260);
  }

  function subscribeSharedRealtime(tenantId) {
    if (!sb || !tenantId || typeof sb.channel !== 'function') return;
    if (sharedRealtimeTenantId === tenantId && sharedRealtimeChannel) return;
    unsubscribeSharedRealtime();
    sharedRealtimeTenantId = tenantId;
    sharedRealtimeChannel = sb
      .channel(`stokar-shared-${tenantId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'activity_logs',
          filter: `tenant_id=eq.${tenantId}`
        },
        (payload) => {
          const isOwnInsert = payload.eventType === 'INSERT'
            && payload.new
            && currentUser
            && payload.new.actor_id === currentUser.id;
          if (!isOwnInsert) {
            scheduleSharedStoreSync();
          }
        }
      )
      .subscribe();
  }

  async function refreshSharedStoreData(force = false) {
    if (!sb || !activeTenant || !state || sharedSyncInFlight || navigator.onLine === false) return;
    if (!force && (Date.now() - lastSharedSyncAt) < 4000) return;
    if (pendingSoldUpdates.size > 0) return;

    sharedSyncInFlight = true;
    const tid = activeTenant.id;
    try {
      const [monthsRes, productsRes, cashRes, actRes] = await Promise.all([
        sb.from('months').select('id, month_key, stor_paid, stor_paid_at').eq('tenant_id', tid).order('month_key', { ascending: true }),
        sb.from('products').select('id, month_id, name, category, harga_stor, harga_jual, stok_awal, barang_laku, omzet_terkunci, modal_terkunci, sort_order, last_accessed_at, updated_at, created_at').eq('tenant_id', tid).order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
        sb.from('cashflows').select('id, month_id, type, amount, description, tx_date').eq('tenant_id', tid).order('tx_date', { ascending: false }),
        sb.from('activity_logs')
          .select('*')
          .eq('tenant_id', tid)
          .gte('created_at', eighteenMonthsAgoISO())
          .order('created_at', { ascending: false })
          .limit(650)
      ]);

      if (!activeTenant || activeTenant.id !== tid || !state) return;
      if (monthsRes.error || productsRes.error || cashRes.error) return;

      const monthsMap = {};
      const idToKey = {};
      for (const m of (monthsRes.data || [])) {
        idToKey[m.id] = m.month_key;
        monthsMap[m.month_key] = {
          id: m.id,
          products: [],
          cashflows: [],
          storPaid: Boolean(m.stor_paid),
          storPaidAt: m.stor_paid_at
        };
      }
      if (Object.keys(monthsMap).length === 0) return;

      for (const p of (productsRes.data || [])) {
        const mk = idToKey[p.month_id];
        if (!mk) continue;
        const lakuVal = Math.max(0, Number(p.barang_laku) || 0);
        monthsMap[mk].products.push({
          id: p.id,
          name: p.name,
          category: p.category || 'Umum',
          stor: p.harga_stor,
          jual: p.harga_jual,
          stokAwal: p.stok_awal,
          laku: lakuVal,
          omzetTerkunci: p.omzet_terkunci ?? (lakuVal * (Number(p.harga_jual) || 0)),
          modalTerkunci: p.modal_terkunci ?? (lakuVal * (Number(p.harga_stor) || 0)),
          sortOrder: p.sort_order || 0,
          lastAccessedAt: p.last_accessed_at || p.updated_at || p.created_at || ''
        });
      }

      for (const c of (cashRes.data || [])) {
        const mk = idToKey[c.month_id];
        if (!mk) continue;
        monthsMap[mk].cashflows.push({
          id: c.id,
          type: c.type,
          amount: c.amount,
          desc: c.description,
          date: c.tx_date
        });
      }

      const sortedKeys = Object.keys(monthsMap).sort();
      state.months = monthsMap;
      if (!state.months[state.activeMonth]) {
        state.activeMonth = sortedKeys[sortedKeys.length - 1];
      }
      if (!actRes.error && Array.isArray(actRes.data)) {
        state.activities = normalizeActivityLogs(actRes.data, tid);
      }

      lastSharedSyncAt = Date.now();
      saveWorkspaceCache();
      renderAll(false);
      renderMonthSelector();
    } catch {
      /* silent background sync */
    } finally {
      sharedSyncInFlight = false;
    }
  }

  function getSavedTenantId(userId) {
    if (!userId) return null;
    try { return localStorage.getItem(ACTIVE_TENANT_KEY_PREFIX + userId); } catch { return null; }
  }

  function setSavedTenantId(userId, tenantId) {
    if (!userId || !tenantId) return;
    try { localStorage.setItem(ACTIVE_TENANT_KEY_PREFIX + userId, tenantId); } catch { /* ignore */ }
  }

  function addDaysISO(baseIso, days) {
    const d = new Date(baseIso + 'T00:00:00');
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function debounce(fn, wait = 90) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), wait);
    };
  }

  function saveWorkspaceCache() {
    if (!currentUser || !activeTenant || !state) return;
    try {
      sessionStorage.setItem(CACHE_PREFIX + currentUser.id, JSON.stringify({
        userMemberships,
        pendingInvites,
        activeTenant,
        activeRole,
        state
      }));
    } catch { /* ignore quota errors */ }
  }

  function readWorkspaceCache(userId) {
    try {
      const raw = sessionStorage.getItem(CACHE_PREFIX + userId);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function clearWorkspaceCache() {
    try {
      if (currentUser) sessionStorage.removeItem(CACHE_PREFIX + currentUser.id);
    } catch { /* ignore */ }
  }

  function flushPendingSoldUpdates() {
    if (!sb || !activeTenant || pendingSoldUpdates.size === 0) return;
    const entries = [...pendingSoldUpdates.entries()];
    pendingSoldUpdates.clear();
    const nowIso = new Date().toISOString();
    for (const [productId, payload] of entries) {
      clearTimeout(soldSyncTimers.get(productId));
      soldSyncTimers.delete(productId);
      const upd = (payload && typeof payload === 'object')
        ? {
            barang_laku: payload.laku,
            omzet_terkunci: payload.omzetTerkunci,
            modal_terkunci: payload.modalTerkunci,
            last_accessed_at: payload.lastAccessedAt || nowIso,
            updated_at: nowIso
          }
        : { barang_laku: payload, last_accessed_at: nowIso, updated_at: nowIso };
      sb.from('products')
        .update(upd)
        .eq('id', productId)
        .eq('tenant_id', activeTenant.id)
        .then(() => {});
    }
  }

  // ================= UTILITIES =================
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function currentMonthKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  function todayISO() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  function formatMonthLabel(key) {
    const [y, m] = key.split('-');
    return `${MONTH_NAMES[parseInt(m, 10) - 1] || m} ${y}`;
  }

  function formatShortMonth(key) {
    const [y, m] = key.split('-');
    return `${(MONTH_NAMES[parseInt(m, 10) - 1] || m).slice(0, 3)} '${y.slice(2)}`;
  }

  function formatRp(num) {
    const n = Math.round(Number(num) || 0);
    const sign = n < 0 ? '-' : '';
    return `${sign}Rp ${Math.abs(n).toLocaleString('id-ID')}`;
  }

  function trimDecID(val, digits) {
    return val.toFixed(digits).replace(/\.?0+$/, '').replace('.', ',');
  }

  function buildRpCandidates(num, prefix = '') {
    const n = Math.round(Number(num) || 0);
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    const full = `${prefix}${sign}Rp ${abs.toLocaleString('id-ID')}`;
    const list = [full];

    let unit = '';
    let div = 1;
    if (abs >= 1_000_000_000_000) { unit = 'T'; div = 1_000_000_000_000; }
    else if (abs >= 1_000_000_000) { unit = 'M'; div = 1_000_000_000; }
    else if (abs >= 1_000_000) { unit = 'Jt'; div = 1_000_000; }
    else if (abs >= 1_000) { unit = 'Rb'; div = 1_000; }

    if (unit) {
      const scaled = abs / div;
      for (const c of [
        `${prefix}${sign}Rp ${trimDecID(scaled, 2)} ${unit}`,
        `${prefix}${sign}Rp ${trimDecID(scaled, 1)} ${unit}`,
        `${prefix}${sign}Rp ${trimDecID(scaled, 1)}${unit}`,
        `${prefix}${sign}Rp ${Math.round(scaled)}${unit}`
      ]) {
        if (!list.includes(c)) list.push(c);
      }
    }
    return list;
  }

  function buildPcsCandidates(num) {
    const n = Math.max(0, Math.round(Number(num) || 0));
    const full = `${n.toLocaleString('id-ID')} pcs`;
    const list = [full];

    let unit = '';
    let div = 1;
    if (n >= 1_000_000_000) { unit = 'M'; div = 1_000_000_000; }
    else if (n >= 1_000_000) { unit = 'Jt'; div = 1_000_000; }
    else if (n >= 10_000) { unit = 'Rb'; div = 1_000; }

    if (unit) {
      const scaled = n / div;
      for (const c of [
        `${trimDecID(scaled, 2)} ${unit} pcs`,
        `${trimDecID(scaled, 1)} ${unit} pcs`,
        `${trimDecID(scaled, 1)}${unit} pcs`,
        `${Math.round(scaled)}${unit}`
      ]) {
        if (!list.includes(c)) list.push(c);
      }
    }
    return list;
  }

  function applySmartCandidates(el, candidates) {
    if (!el || !candidates.length) return;
    const full = candidates[0];
    el.textContent = full;
    if (el.clientWidth <= 0) {
      el.removeAttribute('title');
      return;
    }
    if (el.scrollWidth <= el.clientWidth) {
      el.removeAttribute('title');
      return;
    }
    for (let i = 1; i < candidates.length; i++) {
      el.textContent = candidates[i];
      if (el.scrollWidth <= el.clientWidth) {
        el.title = full;
        return;
      }
    }
    el.title = full;
  }

  function setSmartRp(el, num, prefix = '') {
    if (!el) return;
    el.dataset.smartNum = String(Math.round(Number(num) || 0));
    el.dataset.smartKind = 'rp';
    el.dataset.smartPrefix = prefix;
    applySmartCandidates(el, buildRpCandidates(num, prefix));
  }

  function setSmartPcs(el, num) {
    if (!el) return;
    el.dataset.smartNum = String(Math.max(0, Math.round(Number(num) || 0)));
    el.dataset.smartKind = 'pcs';
    applySmartCandidates(el, buildPcsCandidates(num));
  }

  function refitSmartNumbers() {
    $$('[data-smart-num]').forEach((el) => {
      if (el.clientWidth <= 0) return;
      const num = Number(el.dataset.smartNum) || 0;
      if (el.dataset.smartKind === 'pcs') {
        applySmartCandidates(el, buildPcsCandidates(num));
      } else {
        applySmartCandidates(el, buildRpCandidates(num, el.dataset.smartPrefix || ''));
      }
    });
  }

  function parseRpInput(val) {
    const digits = String(val ?? '').replace(/\D/g, '');
    return digits ? parseInt(digits, 10) : 0;
  }

  function formatRpInputValue(num, allowZero = false) {
    if (num === '' || num === null || num === undefined) return '';
    const n = Math.max(0, Math.round(Number(num) || 0));
    if (n === 0 && !allowZero) return '';
    return n.toLocaleString('id-ID');
  }

  function formatLiveRupiahInput(el) {
    if (!el) return;
    const raw = el.value;
    const selStart = el.selectionStart ?? raw.length;
    const digitsBeforeCaret = raw.slice(0, selStart).replace(/\D/g, '').length;
    const allDigits = raw.replace(/\D/g, '');
    if (!allDigits) {
      el.value = '';
      return;
    }
    const cleanNum = parseInt(allDigits, 10);
    const formatted = cleanNum.toLocaleString('id-ID');
    el.value = formatted;

    // Restore caret position right after the same count of digits
    let seen = 0;
    let newPos = formatted.length;
    for (let i = 0; i < formatted.length; i++) {
      if (/\d/.test(formatted[i])) seen++;
      if (seen === digitsBeforeCaret) {
        newPos = i + 1;
        break;
      }
    }
    if (digitsBeforeCaret === 0) newPos = 0;
    try { el.setSelectionRange(newPos, newPos); } catch { /* ignore */ }
  }

  function updateOnlineStatus() {
    if (state) renderNotifications();
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getInitials(text) {
    const clean = String(text || 'YS').trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return clean.slice(0, 2).toUpperCase() || 'YS';
  }

  // ================= SUPABASE INIT =================
  function initSupabaseClient() {
    try { localStorage.removeItem('sb-yerfedvcymqjhywrxcbc-auth-token'); } catch { /* ignore */ }
    const cfg = window.YSTD_CONFIG || {};
    if (cfg.SUPABASE_URL && cfg.SUPABASE_PUBLISHABLE_KEY && window.supabase && window.supabase.createClient) {
      sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
        auth: {
          storageKey: 'stokar_tenant_auth_v1',
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true
        }
      });
    } else {
      sb = null;
    }
  }

  function setLoading(show, text = 'Memuat Stokar...') {
    $('#loadingText').textContent = text;
    $('#loadingOverlay').classList.toggle('hidden', !show);
  }

  function hasSeenIntro() {
    try {
      return localStorage.getItem(INTRO_SEEN_KEY) === '1';
    } catch {
      return false;
    }
  }

  function getEntryScreen() {
    return hasSeenIntro() ? 'authScreen' : 'introScreen';
  }

  function setIntroSlide(idx) {
    introSlideIdx = ((idx % 3) + 3) % 3;
    $$('[data-slide-panel]').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.slidePanel) === introSlideIdx);
    });
    $$('[data-intro-dot]').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.introDot) === introSlideIdx);
    });
  }

  function finishIntroToAuth() {
    try { localStorage.setItem(INTRO_SEEN_KEY, '1'); } catch { /* ignore */ }
    showScreen('authScreen');
  }

  function hydrateIntroImages() {
    if (introImagesHydrated) return;
    introImagesHydrated = true;
    const imgs = [...$$('[data-intro-src]')];
    if (imgs[0] && !imgs[0].getAttribute('src')) {
      imgs[0].src = imgs[0].dataset.introSrc;
    }
    // Preload slides 2 & 3 right after slide 1 starts so swipe has 0ms lag
    setTimeout(() => {
      for (let i = 1; i < imgs.length; i++) {
        if (imgs[i] && !imgs[i].getAttribute('src')) {
          imgs[i].src = imgs[i].dataset.introSrc;
        }
      }
    }, 60);
  }

  function showScreen(screenId) {
    if (screenId === 'introScreen') hydrateIntroImages();
    $('#introScreen').classList.toggle('hidden', screenId !== 'introScreen');
    $('#authScreen').classList.toggle('hidden', screenId !== 'authScreen');
    $('#onboardingScreen').classList.toggle('hidden', screenId !== 'onboardingScreen');
    $('#expiredScreen').classList.toggle('hidden', screenId !== 'expiredScreen');
    $('#inviteScreen').classList.toggle('hidden', screenId !== 'inviteScreen');
    $('#appShell').classList.toggle('hidden', screenId !== 'appShell');
  }

  function getEffectiveExpiryForTenant(tenant) {
    if (!tenant || tenant.plan !== 'pro') return null;
    return tenant.plan_expires_at || null;
  }

  function getDaysRemainingForTenant(tenant) {
    const exp = getEffectiveExpiryForTenant(tenant);
    if (!exp) return null;
    const today = new Date(todayISO() + 'T00:00:00');
    const expDate = new Date(exp + 'T00:00:00');
    return Math.ceil((expDate - today) / (1000 * 60 * 60 * 24));
  }

  function isTenantExpiredObj(tenant) {
    const days = getDaysRemainingForTenant(tenant);
    return days !== null && days < 0;
  }

  function isTenantEffectivelyPro(tenant) {
    return Boolean(tenant && tenant.is_active !== false && tenant.plan === 'pro' && !isTenantExpiredObj(tenant));
  }

  function isTenantLockedObj(tenant) {
    return !tenant || tenant.is_active === false;
  }

  function getPrimaryOwnedTenantId() {
    const owned = getOwnedMemberships();
    if (!owned.length) return null;
    const sorted = [...owned].sort((a, b) =>
      String(a.tenant.created_at || '').localeCompare(String(b.tenant.created_at || ''))
    );
    return sorted[0].tenant.id;
  }

  function isMembershipProLocked(m) {
    if (!m || !m.tenant || m.tenant.is_active === false) return false;
    if (isTenantEffectivelyPro(m.tenant)) return false;
    if (m.role !== 'owner') return true;
    const primaryId = getPrimaryOwnedTenantId();
    return Boolean(primaryId && m.tenant.id !== primaryId);
  }

  function isProPlan() {
    return isTenantEffectivelyPro(activeTenant);
  }

  function getEffectiveExpiryDate() {
    return isProPlan() ? getEffectiveExpiryForTenant(activeTenant) : null;
  }

  function getDaysRemaining() {
    return isProPlan() ? getDaysRemainingForTenant(activeTenant) : null;
  }

  function isActiveTenantExpired() {
    return isTenantExpiredObj(activeTenant);
  }

  function isActiveTenantLocked() {
    return isTenantLockedObj(activeTenant);
  }

  function getOwnedMemberships() {
    return userMemberships.filter((m) => m.role === 'owner' && m.tenant);
  }

  function getStaffMemberships() {
    return userMemberships.filter((m) => m.role !== 'owner' && m.tenant);
  }

  function hasActiveProOwnedStore() {
    return getOwnedMemberships().some((m) => isTenantEffectivelyPro(m.tenant));
  }

  function getAccessibleProductIds(monthData) {
    if (!monthData || isProPlan()) return null;
    const prods = monthData.products || [];
    if (prods.length <= PLAN_LIMITS.free.maxProducts) return null;
    const ranked = [...prods].sort((a, b) => {
      const ta = String(a.lastAccessedAt || '');
      const tb = String(b.lastAccessedAt || '');
      if (tb !== ta) return tb.localeCompare(ta);
      return (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0);
    });
    return new Set(ranked.slice(0, PLAN_LIMITS.free.maxProducts).map((p) => p.id));
  }

  function isProductLockedByFree(p, accessibleSet = null) {
    if (!p || isProPlan()) return false;
    const set = accessibleSet || getAccessibleProductIds(getActiveMonthData());
    return Boolean(set && !set.has(p.id));
  }

  function isOwnerRole() {
    return activeRole === 'owner';
  }

  function updatePlanVisibility() {
    const pro = isProPlan();
    const owner = isOwnerRole();
    $$('.owner-only').forEach((el) => el.classList.toggle('hidden', !owner));
    $$('.free-only').forEach((el) => {
      const needOwner = el.classList.contains('owner-only');
      el.classList.toggle('hidden', pro || (needOwner && !owner));
    });
    $$('.pro-lock-icon').forEach((el) => el.classList.toggle('hidden', pro));
    const proTopBtn = $('#btnUpgradeTop');
    if (proTopBtn) {
      proTopBtn.classList.toggle('is-pro', pro);
      proTopBtn.title = pro ? 'Paket Pro Aktif' : 'Upgrade ke Paket Pro';
    }
  }

  function isStandalonePwa() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function openInstallPwaModal(fromAutoSuggest = false) {
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
    const manualBox = $('#installPwaManualSteps');
    const installBtn = $('#btnConfirmInstallPwa');

    if (isStandalonePwa()) {
      showToast('Aplikasi Stokar sudah terinstal di perangkat Anda.');
      return;
    }

    if (deferredInstallPrompt) {
      manualBox.classList.add('hidden');
      installBtn.classList.remove('hidden');
    } else if (isIos) {
      manualBox.innerHTML = '<strong>Cara Instal di iPhone / Safari:</strong><br/>1. Ketuk ikon <strong>Bagikan (Share)</strong> di bagian bawah browser.<br/>2. Pilih <strong>Tambahkan ke Layar Utama (Add to Home Screen)</strong>, lalu ketuk <strong>Tambah</strong>.';
      manualBox.classList.remove('hidden');
      installBtn.classList.add('hidden');
    } else {
      manualBox.innerHTML = '<strong>Cara Instal di HP / Browser:</strong><br/>1. Ketuk menu titik tiga (<strong>&#8942;</strong>) di pojok kanan atas browser Chrome.<br/>2. Pilih <strong>Instal aplikasi</strong> atau <strong>Tambahkan ke layar utama</strong>.';
      manualBox.classList.remove('hidden');
      installBtn.classList.add('hidden');
    }

    if (fromAutoSuggest && currentUser) {
      try { localStorage.setItem(PWA_PROMPTED_PREFIX + currentUser.id, '1'); } catch { /* ignore */ }
    }
    openModal('installPwaModal');
  }

  async function triggerNativePwaInstall() {
    if (!deferredInstallPrompt) {
      closeModal('installPwaModal');
      return;
    }
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    closeModal('installPwaModal');
    if (choice && choice.outcome === 'accepted') {
      showToast('Aplikasi Stokar berhasil diinstal!');
    }
  }

  function maybeSuggestInstallPwa() {
    if (!currentUser || isStandalonePwa()) return;
    const isMobile = /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '') || window.innerWidth <= 780;
    if (!isMobile) return;
    try {
      if (localStorage.getItem(PWA_PROMPTED_PREFIX + currentUser.id) === '1') return;
    } catch { /* ignore */ }
    setTimeout(() => openInstallPwaModal(true), 350);
  }

  function openUpgradeModal(reason = '') {
    const cfg = window.YSTD_CONFIG || {};
    const monthly = cfg.PRICING?.monthly || 14500;
    const yearly = cfg.PRICING?.yearly || 99000;
    $('#priceMonthlyLabel').textContent = `Rp${monthly.toLocaleString('id-ID')}/bulan`;
    $('#priceMonthlyDaily').textContent = 'Rp483/hari';
    $('#priceYearlyLabel').textContent = `Rp${yearly.toLocaleString('id-ID')}/tahun`;
    $('#priceYearlyDaily').textContent = 'Rp271/hari';

    const pro = isProPlan();
    const days = getDaysRemaining();
    $('#upgradeModalTitle').textContent = pro ? 'Kelebihan Paket Pro' : 'Paket Pro vs Free';

    const box = $('#upgradeReasonBox');
    if (reason) {
      box.textContent = reason;
      box.classList.remove('hidden');
    } else {
      const planText = pro ? 'Pro' : 'Free';
      const expInfo = pro && days !== null ? ` | Sisa ${Math.max(0, days)} hari` : (!pro ? ' | Gratis Selamanya' : '');
      box.innerHTML = `<strong>${planText}</strong>${expInfo}`;
      box.classList.remove('hidden');
    }

    const cfgLynk = cfg.LYNK_CHECKOUT || {};
    const hasLynk = Boolean((cfgLynk.monthly || '').trim() || (cfgLynk.yearly || '').trim());
    const emailHint = $('#lynkEmailHint');
    const checkBtn = $('#btnCheckProStatus');
    const waHelpBtn = $('#btnUpgradeWaHelp');

    if (emailHint) {
      emailHint.classList.toggle('hidden', !hasLynk);
      const emVal = $('#lynkEmailValue');
      if (emVal) emVal.textContent = currentUser?.email || '-';
    }
    if (checkBtn) checkBtn.classList.toggle('hidden', !hasLynk);
    if (waHelpBtn) waHelpBtn.classList.toggle('hidden', !hasLynk);

    const ctaBtn = $('#btnProceedUpgrade');
    if (ctaBtn) {
      ctaBtn.textContent = hasLynk
        ? (pro ? 'Perpanjang Otomatis via Lynk.id' : 'Bayar Otomatis via Lynk.id')
        : (pro ? 'Perpanjang Paket Pro' : 'Upgrade ke Pro Sekarang');
    }
    openModal('upgradeModal');
  }

  function getSelectedUpgradeCycle() {
    const cycleEl = document.querySelector('input[name="upgradeCycle"]:checked');
    return cycleEl && cycleEl.value === 'monthly' ? 'monthly' : 'yearly';
  }

  function buildUpgradeMessage() {
    const cfg = window.YSTD_CONFIG || {};
    const isMonthly = getSelectedUpgradeCycle() === 'monthly';
    const monthly = cfg.PRICING?.monthly || 14500;
    const yearly = cfg.PRICING?.yearly || 99000;
    const paketText = isMonthly
      ? `Pro Bulanan (Rp${monthly.toLocaleString('id-ID')}/bulan)`
      : `Pro Tahunan (Rp${yearly.toLocaleString('id-ID')}/tahun)`;
    const email = currentUser?.email || '-';
    return `Halo, saya mau upgrade paket Stokar ke ${paketText}.\nEmail akun: ${email}\nBoleh info cara pembayarannya?`;
  }

  function openUpgradeWhatsApp() {
    const cfg = window.YSTD_CONFIG || {};
    const msg = buildUpgradeMessage();
    const wa = String(cfg.UPGRADE_WHATSAPP || '').replace(/\D/g, '');
    if (wa) {
      window.open(`https://wa.me/${wa}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
      return;
    }
    const email = cfg.UPGRADE_EMAIL || 'yathufustd@gmail.com';
    window.location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Upgrade ke Pro - Stokar')}&body=${encodeURIComponent(msg)}`;
  }

  function proceedUpgradeRequest() {
    const cfg = window.YSTD_CONFIG || {};
    const cycle = getSelectedUpgradeCycle();
    const lynkUrl = String(cfg.LYNK_CHECKOUT?.[cycle] || '').trim();
    if (lynkUrl) {
      awaitingPaymentRefresh = true;
      window.open(lynkUrl, '_blank', 'noopener');
      showToast('Gunakan email login Anda saat bayar di Lynk.id agar Pro langsung aktif otomatis!');
      return;
    }
    openUpgradeWhatsApp();
  }

  async function checkProActivationStatus(silent = false) {
    if (!sb || !activeTenant) return;
    const btn = $('#btnCheckProStatus');
    if (btn && !silent) {
      btn.disabled = true;
      btn.textContent = 'Memeriksa status...';
    }
    try {
      const prevWasPro = isTenantEffectivelyPro(activeTenant);
      const prevExp = activeTenant.plan_expires_at || '';
      const { data, error } = await sb
        .from('tenants')
        .select('id, name, plan, is_active, plan_expires_at, category_order, created_at')
        .eq('id', activeTenant.id)
        .single();
      if (error || !data) {
        if (!silent) showToast('Gagal memeriksa status. Coba beberapa saat lagi.');
        return;
      }

      const upgraded = isTenantEffectivelyPro(data) && (!prevWasPro || (data.plan_expires_at || '') > prevExp);
      activeTenant = data;
      const m = userMemberships.find((x) => x.tenant && x.tenant.id === data.id);
      if (m) m.tenant = data;

      if (upgraded) {
        awaitingPaymentRefresh = false;
        updatePlanVisibility();
        saveWorkspaceCache();
        closeModal('upgradeModal');
        renderAll(true);
        showToast('Pembayaran terkonfirmasi! Paket Pro Anda kini aktif.');
      } else if (!silent) {
        showToast('Pembayaran belum terdeteksi. Pastikan email saat bayar sama, lalu coba cek lagi.');
      }
    } finally {
      if (btn && !silent) {
        btn.disabled = false;
        btn.textContent = 'Sudah Bayar? Cek Status Pro';
      }
    }
  }

  function buildHelpdeskMessage() {
    const storeName = activeTenant?.name || '-';
    const email = currentUser?.email || '-';
    const planLabel = isProPlan() ? 'Pro' : 'Free';
    const statusText = 'Akses Nonaktif';

    return [
      'Halo Admin Stokar (Helpdesk),',
      'Akses usaha saya sedang terkunci. Mohon bantuan untuk aktivasi kembali.',
      '',
      `Nama Usaha: ${storeName}`,
      `Email Akun: ${email}`,
      `Paket: ${planLabel}`,
      `Status: ${statusText}`
    ].join('\n');
  }

  function proceedExpiredHelpdesk() {
    const cfg = window.YSTD_CONFIG || {};
    const msg = buildHelpdeskMessage();
    const wa = String(cfg.UPGRADE_WHATSAPP || '').replace(/\D/g, '');
    if (wa) {
      window.open(`https://wa.me/${wa}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
      return;
    }
    const email = cfg.UPGRADE_EMAIL || 'yathufustd@gmail.com';
    window.location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Helpdesk Stokar - Akses Usaha')}&body=${encodeURIComponent(msg)}`;
  }

  function renderLockedAccountScreen() {
    const isPro = isProPlan();
    const statusLabel = 'Nonaktif / Terkunci';

    $('#expiredTitle').textContent = 'Akses Usaha Terkunci';
    $('#expiredDesc').textContent = `Akses usaha "${activeTenant?.name || '-'}" sedang dinonaktifkan. Semua fitur terkunci kecuali menghubungi Admin Helpdesk via WhatsApp.`;

    $('#expiredMetaBox').innerHTML = `
      <div class="expired-meta-row"><span>Email Akun</span><strong>${escHtml(currentUser?.email || '-')}</strong></div>
      <div class="expired-meta-row"><span>Nama Usaha</span><strong>${escHtml(activeTenant?.name || '-')}</strong></div>
      <div class="expired-meta-row"><span>Paket</span><strong>${isPro ? 'Pro' : 'Free'}</strong></div>
      <div class="expired-meta-row"><span>Status</span><strong style="color:var(--accent-coral)">${escHtml(statusLabel)}</strong></div>
    `;

    const otherActive = userMemberships.filter((m) => m.tenant && m.tenant.id !== activeTenant?.id && !isTenantLockedObj(m.tenant) && !isMembershipProLocked(m));
    const otherWrap = $('#expiredOtherStoresWrap');
    if (otherActive.length > 0) {
      otherWrap.innerHTML = `
        <span class="expired-other-label">Atau buka ruang usaha lain yang masih aktif:</span>
        ${otherActive.map((m) => `
          <button type="button" class="btn-secondary small full-width" data-switch-store="${m.tenant.id}">
            <span>${escHtml(m.tenant.name)} (${m.role === 'owner' ? 'Usaha Pribadi' : 'Usaha Owner'})</span>
          </button>
        `).join('')}
      `;
      otherWrap.classList.remove('hidden');
    } else {
      otherWrap.innerHTML = '';
      otherWrap.classList.add('hidden');
    }

    showScreen('expiredScreen');
  }

  function setSyncBadge() {
    // Cloud indicator removed per user preference
  }

  function prepareOnboardingScreen() {
    const userInp = $('#onboardUserName');
    const storeInp = $('#onboardStoreName');
    if (userInp) userInp.value = '';
    if (storeInp) storeInp.value = '';
    showScreen('onboardingScreen');
    setTimeout(() => userInp?.focus(), 40);
  }

  function setAuthNotice(msg, isSuccess = false) {
    const el = $('#authNotice');
    if (!msg) {
      el.classList.add('hidden');
      return;
    }
    el.textContent = msg;
    el.classList.toggle('success', isSuccess);
    el.classList.remove('hidden');
  }

  // ================= CLOUD DATA LAYER (SUPABASE) =================
  async function loadCloudWorkspace(preferredTenantId = null) {
    if (workspaceLoadInFlight || !currentUser) return;
    workspaceLoadInFlight = true;

    const targetId = preferredTenantId || getSavedTenantId(currentUser.id);

    // Instant warm paint from sessionStorage cache (Stale-While-Revalidate)
    const cached = readWorkspaceCache(currentUser.id);
    let hydratedFromCache = false;
    if (!preferredTenantId && cached && cached.activeTenant && cached.state && !state && (!targetId || cached.activeTenant.id === targetId)) {
      userMemberships = Array.isArray(cached.userMemberships) ? cached.userMemberships : [];
      pendingInvites = Array.isArray(cached.pendingInvites) ? cached.pendingInvites : [];
      activeTenant = cached.activeTenant;
      activeRole = cached.activeRole || 'owner';
      state = cached.state;
      updatePlanVisibility();
      if (!isActiveTenantLocked()) {
        showScreen('appShell');
        setLoading(false);
        setSyncBadge('syncing', 'Menyinkronkan...');
        renderAll(true);
        hydratedFromCache = true;
      }
    }

    if (!hydratedFromCache) {
      setLoading(true, 'Mengambil data usaha Anda...');
    }

    try {
      // 1. Fetch ALL memberships & pending staff invitations in parallel
      const [memRes, invRes] = await Promise.all([
        sb.from('tenant_members')
          .select('role, status, created_at, tenant:tenants(id, name, plan, is_active, plan_expires_at, category_order, created_at)')
          .eq('user_id', currentUser.id)
          .order('created_at', { ascending: true }),
        sb.rpc('user_list_pending_invites')
      ]);

      const { data: memberships, error: memErr } = memRes;
      if (memErr) {
        setLoading(false);
        showScreen('authScreen');
        setAuthNotice('Gagal membaca data usaha: ' + memErr.message);
        return;
      }

      userMemberships = (memberships || []).filter((m) => m && m.tenant && m.status !== 'pending');
      pendingInvites = !invRes.error && Array.isArray(invRes.data) ? invRes.data : [];

      if (userMemberships.length === 0) {
        clearWorkspaceCache();
        activeTenant = null;
        state = null;
        setLoading(false);
        if (pendingInvites.length > 0) {
          renderInviteScreen();
          showScreen('inviteScreen');
          return;
        }
        prepareOnboardingScreen();
        return;
      }

      // Pick chosen usaha (saved/requested if accessible -> first unlocked usaha -> first non-suspended -> first)
      let chosen = targetId ? userMemberships.find((m) => m.tenant.id === targetId) : null;
      if (chosen && isMembershipProLocked(chosen)) {
        chosen = null;
      }
      if (!chosen) {
        chosen = userMemberships.find((m) => !isTenantLockedObj(m.tenant) && !isMembershipProLocked(m))
          || userMemberships.find((m) => !isTenantLockedObj(m.tenant))
          || userMemberships[0];
      }

      // If a staff-only user's only managed usaha reverted to Free, let them open their own Free Usaha Pribadi
      if (chosen && isMembershipProLocked(chosen) && getOwnedMemberships().length === 0) {
        clearWorkspaceCache();
        activeTenant = null;
        state = null;
        setLoading(false);
        prepareOnboardingScreen();
        showToast('Akses Pengelola terkunci karena paket usaha kembali ke Free. Silakan buka usaha pribadi Anda.');
        return;
      }

      activeTenant = chosen.tenant;
      activeRole = chosen.role || 'owner';
      setSavedTenantId(currentUser.id, activeTenant.id);

      // Lock all features only if explicitly suspended by Super Admin
      if (isActiveTenantLocked()) {
        clearWorkspaceCache();
        state = null;
        setLoading(false);
        renderLockedAccountScreen();
        return;
      }

      // 2. Load months, products, cashflows, and activity logs in parallel
      const [monthsRes, productsRes, cashRes, actRes] = await Promise.all([
        sb.from('months').select('id, month_key, stor_paid, stor_paid_at').eq('tenant_id', activeTenant.id).order('month_key', { ascending: true }),
        sb.from('products').select('id, month_id, name, category, harga_stor, harga_jual, stok_awal, barang_laku, omzet_terkunci, modal_terkunci, sort_order, last_accessed_at, updated_at, created_at').eq('tenant_id', activeTenant.id).order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
        sb.from('cashflows').select('id, month_id, type, amount, description, tx_date').eq('tenant_id', activeTenant.id).order('tx_date', { ascending: false }),
        sb.from('activity_logs')
          .select('*')
          .eq('tenant_id', activeTenant.id)
          .gte('created_at', eighteenMonthsAgoISO())
          .order('created_at', { ascending: false })
          .limit(650)
      ]);

      if (monthsRes.error || productsRes.error || cashRes.error) {
        setLoading(false);
        showToast('Sebagian data gagal dimuat. Coba refresh halaman.');
      }

      let monthRows = monthsRes.data || [];
      if (monthRows.length === 0) {
        const mk = currentMonthKey();
        const { data: created } = await sb
          .from('months')
          .insert({ tenant_id: activeTenant.id, month_key: mk })
          .select('id, month_key, stor_paid, stor_paid_at')
          .single();
        if (created) monthRows = [created];
      }

      const monthsMap = {};
      const idToKey = {};
      for (const m of monthRows) {
        idToKey[m.id] = m.month_key;
        monthsMap[m.month_key] = {
          id: m.id,
          products: [],
          cashflows: [],
          storPaid: Boolean(m.stor_paid),
          storPaidAt: m.stor_paid_at
        };
      }

      for (const p of (productsRes.data || [])) {
        const mk = idToKey[p.month_id];
        if (!mk) continue;
        const lakuVal = Math.max(0, Number(p.barang_laku) || 0);
        monthsMap[mk].products.push({
          id: p.id,
          name: p.name,
          category: p.category || 'Umum',
          stor: p.harga_stor,
          jual: p.harga_jual,
          stokAwal: p.stok_awal,
          laku: lakuVal,
          omzetTerkunci: p.omzet_terkunci ?? (lakuVal * (Number(p.harga_jual) || 0)),
          modalTerkunci: p.modal_terkunci ?? (lakuVal * (Number(p.harga_stor) || 0)),
          sortOrder: p.sort_order || 0,
          lastAccessedAt: p.last_accessed_at || p.updated_at || p.created_at || ''
        });
      }

      for (const c of (cashRes.data || [])) {
        const mk = idToKey[c.month_id];
        if (!mk) continue;
        monthsMap[mk].cashflows.push({
          id: c.id,
          type: c.type,
          amount: c.amount,
          desc: c.description,
          date: c.tx_date
        });
      }

      const sortedKeys = Object.keys(monthsMap).sort();
      const visibleKeys = sortedKeys;
      const trimmedMonths = {};
      for (const k of visibleKeys) trimmedMonths[k] = monthsMap[k];

      const prevMonth = state?.activeMonth;
      const loadedActiveMonth = (prevMonth && trimmedMonths[prevMonth]) ? prevMonth : (visibleKeys[visibleKeys.length - 1] || currentMonthKey());
      state = {
        storeName: activeTenant.name,
        categoryOrder: Array.isArray(activeTenant.category_order) ? activeTenant.category_order : [],
        activeMonth: loadedActiveMonth,
        months: trimmedMonths,
        activities: (!actRes.error && Array.isArray(actRes.data))
          ? normalizeActivityLogs(actRes.data, activeTenant.id)
          : []
      };
      if (!recapYear || !visibleKeys.some((k) => k.startsWith(recapYear + '-'))) {
        recapYear = loadedActiveMonth.slice(0, 4);
      }

      updatePlanVisibility();
      saveWorkspaceCache();
      lastSharedSyncAt = Date.now();
      subscribeSharedRealtime(activeTenant.id);
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      showScreen('appShell');
      setLoading(false);
      renderAll(true);
      if (!maybeResumePendingStoreDelete()) {
        maybeStartFirstTimeTour();
      }
    } catch (err) {
      console.error('loadCloudWorkspace error:', err);
      setLoading(false);
      if (!state) {
        showScreen('authScreen');
        setAuthNotice('Gagal memuat data usaha. Silakan coba muat ulang halaman.');
      } else {
        showToast('Gagal menyinkronkan data: ' + (err.message || 'Periksa koneksi internet.'));
      }
    } finally {
      workspaceLoadInFlight = false;
    }
  }

  async function bootstrapNewTenant(storeName, fromCreateModal = false, ownerName = '') {
    const cleanName = fromCreateModal ? String(storeName || '').trim() : capitalizeEachWord(String(storeName || '').trim());
    const cleanOwnerName = capitalizeEachWord(String(ownerName || '').trim());
    if (!cleanName) return;

    const ownedCount = getOwnedMemberships().length;
    if (ownedCount >= 1 && !hasActiveProOwnedStore()) {
      closeModal('createStoreModal');
      openUpgradeModal('Fitur buka usaha kedua (maks. 3 usaha) khusus untuk Paket Pro. Upgrade ke Pro untuk mengelola hingga 3 usaha dalam satu akun.');
      return;
    }
    if (ownedCount >= PLAN_LIMITS.pro.maxStores) {
      closeModal('createStoreModal');
      showToast(`Batas maksimal Paket Pro adalah ${PLAN_LIMITS.pro.maxStores} usaha pribadi.`);
      return;
    }

    setLoading(true, 'Menyiapkan ruang usaha Anda...');
    try {
      // 0. Save owner display name if provided during onboarding
      if (cleanOwnerName && currentUser) {
        const curFullName = (currentUser.user_metadata?.full_name || '').trim();
        if (cleanOwnerName !== curFullName) {
          const { data: uData } = await sb.auth.updateUser({
            data: { full_name: cleanOwnerName, name: cleanOwnerName }
          });
          if (uData?.user) {
            currentUser = uData.user;
          } else {
            currentUser.user_metadata = {
              ...(currentUser.user_metadata || {}),
              full_name: cleanOwnerName,
              name: cleanOwnerName
            };
          }
        }
      }

      // 1. Insert tenant
      const { data: tenant, error: tErr } = await sb
        .from('tenants')
        .insert({
          owner_id: currentUser.id,
          name: cleanName
        })
        .select()
        .single();
      if (tErr) throw tErr;

      // 2. Insert membership as owner
      const { error: mErr } = await sb
        .from('tenant_members')
        .insert({ tenant_id: tenant.id, user_id: currentUser.id, role: 'owner' });
      if (mErr) throw mErr;

      // 3. Create initial empty month (0 products, 0 stock)
      const mk = currentMonthKey();
      const { error: moErr } = await sb
        .from('months')
        .insert({ tenant_id: tenant.id, month_key: mk })
        .select()
        .single();
      if (moErr) throw moErr;

      clearWorkspaceCache();
      state = null;
      setSavedTenantId(currentUser.id, tenant.id);
      closeModal('createStoreModal');
      closeModal('accountModal');
      await loadCloudWorkspace(tenant.id);
      showToast(`Ruang usaha "${cleanName}" siap digunakan!`);
      if (!fromCreateModal) startInteractiveTour(true);
    } catch (err) {
      setLoading(false);
      const msg = err?.message || String(err);
      if (/Upgrade ke Pro|Paket Pro/i.test(msg)) {
        closeModal('createStoreModal');
        openUpgradeModal(msg);
      } else {
        showToast('Gagal membuat usaha: ' + msg);
      }
    }
  }

  async function switchStore(tenantId) {
    if (!tenantId || (activeTenant && activeTenant.id === tenantId && state)) {
      closeStoreDropdown();
      return;
    }
    const targetMem = userMemberships.find((m) => m.tenant && m.tenant.id === tenantId);
    closeStoreDropdown();
    closeModal('accountModal');
    if (targetMem && isMembershipProLocked(targetMem)) {
      if (targetMem.role === 'owner') {
        openUpgradeModal('Fitur Multi Usaha khusus Paket Pro. Upgrade ke Pro untuk mengakses kembali usaha tambahan ini.');
      } else {
        showToast('Akses Pengelola terkunci karena paket usaha kembali ke Free. Hubungi Pemilik usaha untuk Upgrade ke Pro.');
      }
      return;
    }
    dashboardCategory = 'all';
    activityPage = 1;
    unsubscribeSharedRealtime();
    flushPendingSoldUpdates();
    clearWorkspaceCache();
    state = null;
    await loadCloudWorkspace(tenantId);
  }

  function requestOpenCreateStore() {
    closeStoreDropdown();
    closeModal('accountModal');
    const ownedCount = getOwnedMemberships().length;
    if (ownedCount >= 1 && !hasActiveProOwnedStore()) {
      openUpgradeModal('Fitur buka usaha kedua (maks. 3 usaha) khusus untuk Paket Pro. Upgrade ke Pro untuk mengelola hingga 3 usaha dalam satu akun.');
      return;
    }
    if (ownedCount >= PLAN_LIMITS.pro.maxStores) {
      showToast(`Batas maksimal Paket Pro adalah ${PLAN_LIMITS.pro.maxStores} usaha pribadi.`);
      return;
    }

    const isFirstPersonal = ownedCount === 0;
    $('#createStoreModalTitle').textContent = isFirstPersonal ? 'Buka Usaha Pribadi' : 'Buka Usaha Baru';
    $('#createStoreModalDesc').textContent = isFirstPersonal
      ? 'Buat ruang usaha pribadi Anda sendiri (Gratis selamanya). Anda tetap bisa berpindah ke usaha Owner kapan saja.'
      : `Sebagai pengguna Paket Pro, Anda dapat mengelola hingga ${PLAN_LIMITS.pro.maxStores} usaha pribadi (${ownedCount}/${PLAN_LIMITS.pro.maxStores} terpakai) dan berpindah usaha kapan saja.`;
    $('#btnCreateStoreSubmit').textContent = isFirstPersonal ? 'Buka Usaha Pribadi' : 'Buat Usaha Baru';
    $('#newStoreNameInput').value = '';
    openModal('createStoreModal');
    setTimeout(() => $('#newStoreNameInput').focus(), 40);
  }

  function isGoogleLinkedUser() {
    if (!currentUser) return true;
    const provider = currentUser.app_metadata?.provider;
    if (provider === 'google') return true;
    const ids = Array.isArray(currentUser.identities) ? currentUser.identities : [];
    return ids.some((it) => it && it.provider === 'google');
  }

  function clearPendingStoreDelete() {
    ownerDeleteState = null;
    try { localStorage.removeItem(PENDING_DEL_STORE_KEY); } catch { /* ignore */ }
  }

  function updateOwnerDeleteModalUI() {
    if (!ownerDeleteState) return;
    const { tenantName, verified } = ownerDeleteState;
    const isGoogle = isGoogleLinkedUser();
    const step1 = $('#ownerDelStep1');
    const step2 = $('#ownerDeleteStoreForm');
    const badge = $('#ownerDelAuthBadge');
    const hint = $('#ownerDelAuthHint');
    const googleBtn = $('#btnVerifyGoogleDelete');
    const pwBox = $('#ownerDelPasswordBox');
    const confirmInput = $('#ownerDelConfirmName');
    const okBtn = $('#btnOwnerDelConfirmOk');

    $('#ownerDelWarningText').innerHTML = `
      Anda akan menghapus permanen usaha <strong>"${escHtml(tenantName)}"</strong>.<br/>
      Seluruh data produk, transaksi, rekap bulanan, dan akses staf pada usaha ini akan terhapus permanen dan <strong>tidak dapat dikembalikan</strong>. Usaha pribadi Anda yang lain tetap aman.
    `;

    step1.classList.toggle('verified', Boolean(verified));
    badge.className = `sa-badge ${verified ? 'active' : 'pending'}`;
    badge.textContent = verified ? 'Terverifikasi' : 'Belum Verifikasi';

    if (verified) {
      hint.textContent = 'Identitas pemilik berhasil diverifikasi. Ketik nama usaha di bawah untuk menyelesaikan penghapusan.';
      googleBtn.classList.add('hidden');
      pwBox.classList.add('hidden');
    } else {
      hint.textContent = isGoogle
        ? `Masukkan kata sandi email (${currentUser?.email || ''}) melalui Google Credentials sebagai konfirmasi tingkat tinggi sebelum menghapus usaha.`
        : `Masukkan kata sandi akun (${currentUser?.email || ''}) sebagai konfirmasi tingkat tinggi sebelum menghapus usaha.`;
      googleBtn.classList.toggle('hidden', !isGoogle);
      pwBox.classList.toggle('hidden', isGoogle);
    }

    step2.classList.toggle('locked', !verified);
    confirmInput.disabled = !verified;
    const typed = (confirmInput.value || '').trim().toLowerCase();
    okBtn.disabled = !verified || typed !== tenantName.trim().toLowerCase();
  }

  function openOwnerDeleteStoreModal(tenantId, alreadyVerified = false) {
    const owned = getOwnedMemberships();
    if (owned.length < 2) {
      showToast('Hapus usaha hanya tersedia jika Anda memiliki lebih dari 1 usaha pribadi.');
      return;
    }
    const target = owned.find((m) => m.tenant.id === tenantId) || owned.find((m) => m.tenant.id === activeTenant?.id);
    if (!target) {
      showToast('Hanya pemilik usaha yang dapat menghapus usaha ini.');
      return;
    }
    closeModal('accountModal');
    closeModal('settingsModal');
    closeStoreDropdown();
    ownerDeleteState = {
      tenantId: target.tenant.id,
      tenantName: target.tenant.name,
      verified: Boolean(alreadyVerified)
    };
    $('#ownerDelConfirmName').value = '';
    $('#ownerDelPasswordInput').value = '';
    const errEl = $('#ownerDelAuthError');
    if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    updateOwnerDeleteModalUI();
    openModal('ownerDeleteStoreModal');
    if (alreadyVerified) {
      setTimeout(() => $('#ownerDelConfirmName').focus(), 40);
    }
  }

  async function startGoogleReauthForDelete() {
    if (!sb || !currentUser || !ownerDeleteState) return;
    const btn = $('#btnVerifyGoogleDelete');
    btn.disabled = true;
    try {
      localStorage.setItem(PENDING_DEL_STORE_KEY, JSON.stringify({
        userId: currentUser.id,
        tenantId: ownerDeleteState.tenantId,
        tenantName: ownerDeleteState.tenantName,
        prevSignInAt: currentUser.last_sign_in_at || '',
        requestedAt: Date.now()
      }));
    } catch { /* ignore */ }

    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: `${window.location.origin}/`,
        queryParams: {
          prompt: 'login',
          login_hint: currentUser.email || '',
          max_age: '0'
        }
      }
    });
    if (error) {
      btn.disabled = false;
      const errEl = $('#ownerDelAuthError');
      errEl.textContent = 'Gagal membuka verifikasi Google: ' + error.message;
      errEl.classList.remove('hidden');
    }
  }

  async function verifyPasswordForDelete() {
    if (!sb || !currentUser || !ownerDeleteState) return;
    const pw = $('#ownerDelPasswordInput').value;
    const errEl = $('#ownerDelAuthError');
    errEl.classList.add('hidden');
    if (!pw) {
      errEl.textContent = 'Masukkan kata sandi akun Anda terlebih dahulu.';
      errEl.classList.remove('hidden');
      return;
    }
    const btn = $('#btnVerifyPasswordDelete');
    btn.disabled = true;
    btn.textContent = 'Memverifikasi...';
    const { data, error } = await sb.auth.signInWithPassword({
      email: currentUser.email,
      password: pw
    });
    btn.disabled = false;
    btn.textContent = 'Verifikasi Kata Sandi';
    if (error) {
      errEl.textContent = 'Kata sandi tidak cocok. Silakan coba lagi.';
      errEl.classList.remove('hidden');
      return;
    }
    if (data?.user) currentUser = data.user;
    ownerDeleteState.verified = true;
    updateOwnerDeleteModalUI();
    showToast('Verifikasi kata sandi berhasil!');
    setTimeout(() => $('#ownerDelConfirmName').focus(), 40);
  }

  function maybeResumePendingStoreDelete() {
    if (!currentUser) return false;
    let pending = null;
    try {
      const raw = localStorage.getItem(PENDING_DEL_STORE_KEY);
      if (raw) pending = JSON.parse(raw);
    } catch { /* ignore */ }
    if (!pending) return false;

    const ageMs = Date.now() - Number(pending.requestedAt || 0);
    if (pending.userId !== currentUser.id || ageMs > 5 * 60 * 1000) {
      clearPendingStoreDelete();
      return false;
    }

    const lastSignInMs = currentUser.last_sign_in_at ? new Date(currentUser.last_sign_in_at).getTime() : 0;
    const freshlyReauthed = (currentUser.last_sign_in_at && currentUser.last_sign_in_at !== pending.prevSignInAt)
      || (lastSignInMs > 0 && (Date.now() - lastSignInMs) < 3 * 60 * 1000);

    try { localStorage.removeItem(PENDING_DEL_STORE_KEY); } catch { /* ignore */ }

    if (!freshlyReauthed) return false;
    const stillOwned = getOwnedMemberships().some((m) => m.tenant.id === pending.tenantId);
    if (!stillOwned || getOwnedMemberships().length < 2) return false;

    openOwnerDeleteStoreModal(pending.tenantId, true);
    showToast('Verifikasi Google berhasil! Ketik nama usaha untuk konfirmasi akhir.');
    return true;
  }

  async function executeOwnerDeleteStore(e) {
    e.preventDefault();
    if (!sb || !ownerDeleteState || !ownerDeleteState.verified) return;
    const { tenantId, tenantName } = ownerDeleteState;
    const confirmName = ($('#ownerDelConfirmName').value || '').trim();
    if (confirmName.toLowerCase() !== tenantName.trim().toLowerCase()) return;

    const btn = $('#btnOwnerDelConfirmOk');
    btn.disabled = true;
    btn.textContent = 'Menghapus...';

    const { error } = await sb.rpc('owner_delete_store', {
      p_tenant_id: tenantId,
      p_confirm_name: confirmName
    });

    btn.textContent = 'Hapus Usaha Permanen';
    if (error) {
      btn.disabled = false;
      const errEl = $('#ownerDelAuthError');
      errEl.textContent = error.message || 'Gagal menghapus usaha.';
      errEl.classList.remove('hidden');
      if (/Verifikasi ulang/i.test(error.message || '')) {
        ownerDeleteState.verified = false;
        updateOwnerDeleteModalUI();
      }
      return;
    }

    const nextStore = userMemberships.find((m) => m.tenant && m.tenant.id !== tenantId);
    clearPendingStoreDelete();
    closeModal('ownerDeleteStoreModal');
    clearWorkspaceCache();
    state = null;
    if (nextStore) {
      setSavedTenantId(currentUser.id, nextStore.tenant.id);
    }
    await loadCloudWorkspace(nextStore ? nextStore.tenant.id : null);
    showToast(`Usaha "${tenantName}" berhasil dihapus permanen.`);
  }

  function renderInviteScreen() {
    const listEl = $('#inviteScreenList');
    if (!listEl) return;
    listEl.innerHTML = pendingInvites.map((inv) => `
      <article class="invite-card">
        <div>
          <span class="sa-badge active" style="margin-bottom:6px">Undangan Pengelola</span>
          <h3 class="invite-card-title">${escHtml(inv.tenant_name || 'Usaha Owner')}</h3>
          <div class="invite-card-meta">
            Diundang oleh <strong>${escHtml(inv.owner_name || 'Pemilik Usaha')}</strong>
            ${inv.owner_email ? `(${escHtml(inv.owner_email)})` : ''}
          </div>
        </div>
        <div class="invite-card-actions">
          <button type="button" class="btn-secondary small" data-decline-invite="${inv.tenant_id}">Tolak</button>
          <button type="button" class="btn-primary small" data-accept-invite="${inv.tenant_id}">Terima &amp; Kelola</button>
        </div>
      </article>
    `).join('');
  }

  async function respondToInvite(tenantId, accept) {
    if (!sb || !tenantId) return;
    closeNotifPopover();
    closeStoreDropdown();
    closeModal('accountModal');
    setLoading(true, accept ? 'Menerima undangan...' : 'Memproses...');
    try {
      const { error } = await sb.rpc('user_respond_invite', {
        p_tenant_id: tenantId,
        p_accept: Boolean(accept)
      });
      if (error) throw error;

      if (accept) {
        clearWorkspaceCache();
        state = null;
        setSavedTenantId(currentUser.id, tenantId);
        await loadCloudWorkspace(tenantId);
        showToast('Undangan diterima! Anda kini dapat mengelola usaha ini.');
      } else {
        pendingInvites = pendingInvites.filter((inv) => inv.tenant_id !== tenantId);
        setLoading(false);
        showToast('Undangan ditolak.');
        if (userMemberships.length === 0) {
          if (pendingInvites.length > 0) {
            renderInviteScreen();
            showScreen('inviteScreen');
          } else {
            prepareOnboardingScreen();
          }
        } else {
          saveWorkspaceCache();
          renderBrandAndAccount();
          renderNotifications();
          renderDashboard();
        }
      }
    } catch (err) {
      setLoading(false);
      showToast(err?.message || 'Gagal memproses undangan.');
    }
  }

  function getActiveMonthData() {
    if (!state || !state.months) return null;
    return state.months[state.activeMonth] || null;
  }

  function getProductLockedTotals(p) {
    if (!p) return { totalOmzet: 0, totalStor: 0, totalLaba: 0, hasPriceHistory: false };
    const laku = Math.max(0, Number(p.laku) || 0);
    const jual = Math.max(0, Number(p.jual) || 0);
    const stor = Math.max(0, Number(p.stor) || 0);
    if (laku <= 0) {
      return { totalOmzet: 0, totalStor: 0, totalLaba: 0, hasPriceHistory: false };
    }
    const fallbackOmzet = laku * jual;
    const fallbackStor = laku * stor;
    const totalOmzet = (p.omzetTerkunci !== undefined && p.omzetTerkunci !== null)
      ? Math.max(0, Math.round(Number(p.omzetTerkunci) || 0))
      : fallbackOmzet;
    const totalStor = (p.modalTerkunci !== undefined && p.modalTerkunci !== null)
      ? Math.max(0, Math.round(Number(p.modalTerkunci) || 0))
      : fallbackStor;
    const totalLaba = totalOmzet - totalStor;
    const hasPriceHistory = (totalOmzet !== fallbackOmzet) || (totalStor !== fallbackStor);
    return { totalOmzet, totalStor, totalLaba, hasPriceHistory };
  }

  function computeSaleReductionDeltas(monthId, p, removeQty) {
    const curLaku = Math.max(0, Number(p?.laku) || 0);
    const { totalOmzet, totalStor } = getProductLockedTotals(p);
    const qtyToRemove = Math.max(0, Math.min(curLaku, Math.round(Number(removeQty) || 0)));
    if (qtyToRemove <= 0 || curLaku <= 0) return { reduceOmzet: 0, reduceModal: 0 };
    if (qtyToRemove >= curLaku) return { reduceOmzet: totalOmzet, reduceModal: totalStor };

    const prodActs = (state?.activities || []).filter(
      (a) => !a.is_cancelled && a.month_id === monthId && a.target_id === p.id && (a.action_type === 'sale_add' || a.action_type === 'sale_sub')
    );

    // Replay chronological sale lots (oldest -> newest) so reducing laku unwinds the newest price lots first (LIFO)
    const lots = [];
    for (let i = prodActs.length - 1; i >= 0; i--) {
      const act = prodActs[i];
      const dq = Math.round(Number(act.qty_delta) || 0);
      if (dq > 0) {
        const snap = act.after_data || act.before_data || {};
        const fallbackUnitJual = act.amount_delta ? (Number(act.amount_delta) / dq) : p.jual;
        const unitJual = Math.max(0, Number(snap.snapUnitJual ?? snap.jual ?? fallbackUnitJual ?? 0));
        const unitStor = Math.max(0, Number(snap.snapUnitStor ?? snap.stor ?? p.stor ?? 0));
        lots.push({ qty: dq, unitJual, unitStor });
      } else if (dq < 0) {
        let toPop = Math.abs(dq);
        while (toPop > 0 && lots.length > 0) {
          const top = lots[lots.length - 1];
          const take = Math.min(top.qty, toPop);
          top.qty -= take;
          toPop -= take;
          if (top.qty <= 0) lots.pop();
        }
      }
    }

    let totalLotQty = lots.reduce((s, l) => s + l.qty, 0);
    while (totalLotQty > curLaku && lots.length > 0) {
      const oldest = lots[0];
      const drop = Math.min(oldest.qty, totalLotQty - curLaku);
      oldest.qty -= drop;
      totalLotQty -= drop;
      if (oldest.qty <= 0) lots.shift();
    }

    const allLotsOmzet = lots.reduce((s, l) => s + l.qty * l.unitJual, 0);
    const allLotsStor = lots.reduce((s, l) => s + l.qty * l.unitStor, 0);

    let rem = qtyToRemove;
    let reduceOmzet = 0;
    let reduceModal = 0;

    while (rem > 0 && lots.length > 0) {
      const newest = lots[lots.length - 1];
      const take = Math.min(newest.qty, rem);
      reduceOmzet += take * newest.unitJual;
      reduceModal += take * newest.unitStor;
      newest.qty -= take;
      rem -= take;
      if (newest.qty <= 0) lots.pop();
    }

    if (rem > 0) {
      const unloggedQty = Math.max(1, curLaku - totalLotQty);
      const unloggedOmzet = Math.max(0, totalOmzet - allLotsOmzet);
      const unloggedStor = Math.max(0, totalStor - allLotsStor);
      reduceOmzet += Math.round((unloggedOmzet / unloggedQty) * rem);
      reduceModal += Math.round((unloggedStor / unloggedQty) * rem);
    }

    return {
      reduceOmzet: Math.max(0, Math.min(totalOmzet, Math.round(reduceOmzet))),
      reduceModal: Math.max(0, Math.min(totalStor, Math.round(reduceModal)))
    };
  }

  function computeMonthStats(monthData) {
    let omzet = 0, totalStor = 0, totalLaku = 0, totalStokAwal = 0, totalSisaStok = 0;
    let emptyCount = 0, lowCount = 0;

    for (const p of monthData.products) {
      const awal = Math.max(0, Number(p.stokAwal) || 0);
      const laku = Math.max(0, Number(p.laku) || 0);
      const sisa = Math.max(0, awal - laku);
      const locked = getProductLockedTotals(p);
      omzet += locked.totalOmzet;
      totalStor += locked.totalStor;
      totalLaku += laku;
      totalStokAwal += awal;
      totalSisaStok += sisa;
      if (sisa === 0) emptyCount++;
      else if (sisa === 1) lowCount++;
    }

    const marginJual = omzet - totalStor;
    let cashIn = 0, cashOut = 0;
    for (const tx of monthData.cashflows || []) {
      const amt = Math.max(0, Number(tx.amount) || 0);
      if (tx.type === 'in') cashIn += amt;
      else cashOut += amt;
    }

    const totalMasuk = omzet + cashIn;
    const totalKeluar = totalStor + cashOut;
    const labaBersih = totalMasuk - totalKeluar;

    return {
      omzet, totalStor, marginJual, totalLaku, totalStokAwal, totalSisaStok,
      productCount: monthData.products.length, emptyCount, lowCount,
      cashIn, cashOut, totalMasuk, totalKeluar, labaBersih
    };
  }

  // ================= THEME (DARK / LIGHT) =================
  const SUN_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
  const MOON_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
  const DIFF_ARROW_SVG = `<svg class="diff-arrow-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`;

  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(THEME_KEY, t);

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', t === 'dark' ? '#050507' : '#FFFFFF');

    const icon = t === 'dark' ? SUN_SVG : MOON_SVG;
    $$('.theme-icon-slot').forEach((el) => (el.innerHTML = icon));
    $$('.theme-label-text').forEach((el) => {
      el.textContent = t === 'dark' ? 'Tema Terang' : 'Tema Gelap';
    });
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  }

  function applySidebarState(collapsed) {
    const shell = $('#appShell');
    if (shell) shell.classList.toggle('sidebar-collapsed', Boolean(collapsed));
    try { localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0'); } catch { /* ignore */ }
  }

  function toggleSidebar() {
    const shell = $('#appShell');
    if (!shell) return;
    applySidebarState(!shell.classList.contains('sidebar-collapsed'));
    requestAnimationFrame(refitSmartNumbers);
    setTimeout(refitSmartNumbers, 220);
  }

  // ================= NAVIGATION & TOAST =================
  function closeExportMenu() {
    const pop = $('#exportMenuPopover');
    const wrap = $('#exportMenuWrap');
    const btn = $('#btnDownloadReport');
    if (pop) pop.classList.add('hidden');
    if (wrap) wrap.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleExportMenu() {
    const pop = $('#exportMenuPopover');
    const wrap = $('#exportMenuWrap');
    const btn = $('#btnDownloadReport');
    if (!pop) return;
    const willOpen = pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !willOpen);
    if (wrap) wrap.classList.toggle('open', willOpen);
    if (btn) btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }

  function closeStoreDropdown() {
    const pop = $('#storeDropdownPopover');
    const wrap = $('#storeSwitcherWrap');
    const btn = $('#btnStoreDropdown');
    if (pop) pop.classList.add('hidden');
    if (wrap) wrap.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleStoreDropdown() {
    const pop = $('#storeDropdownPopover');
    const wrap = $('#storeSwitcherWrap');
    const btn = $('#btnStoreDropdown');
    if (!pop) return;
    const willOpen = pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !willOpen);
    if (wrap) wrap.classList.toggle('open', willOpen);
    if (btn) btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }

  function closeNotifPopover() {
    const pop = $('#notifPopover');
    const btn = $('#btnNotifTop');
    if (pop) pop.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleNotifPopover() {
    const pop = $('#notifPopover');
    const btn = $('#btnNotifTop');
    if (!pop) return;
    const willOpen = pop.classList.contains('hidden');
    closeExportMenu();
    closeStoreDropdown();
    if (willOpen) renderNotifications();
    pop.classList.toggle('hidden', !willOpen);
    if (btn) btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }

  function isNotifDismissed(key) {
    if (!key) return false;
    try {
      return localStorage.getItem(NOTIF_DISMISS_PREFIX + key) === '1';
    } catch {
      return false;
    }
  }

  function dismissNotification(key) {
    if (!key) return;
    try {
      localStorage.setItem(NOTIF_DISMISS_PREFIX + key, '1');
    } catch { /* ignore */ }
    renderNotifications();
  }

  function buildNotificationsList() {
    const list = [];
    if (!activeTenant || !state) return list;

    if (navigator.onLine === false) {
      list.push({
        tone: 'urgent',
        title: 'Koneksi Internet Terputus',
        desc: 'Anda sedang offline. Sambungkan internet agar perubahan dapat tersimpan ke cloud.'
      });
    }

    for (const inv of pendingInvites) {
      list.push({
        tone: 'info',
        title: `Undangan Usaha: ${inv.tenant_name || 'Usaha Owner'}`,
        desc: `Diundang oleh ${inv.owner_name || 'Pemilik Usaha'}${inv.owner_email ? ` (${inv.owner_email})` : ''}.`,
        actionsHtml: `
          <button type="button" class="btn-secondary small" data-decline-invite="${inv.tenant_id}">Tolak</button>
          <button type="button" class="btn-primary small" data-accept-invite="${inv.tenant_id}">Terima</button>
        `
      });
    }

    const md = getActiveMonthData();
    if (md) {
      const stats = computeMonthStats(md);
      if (stats.emptyCount > 0 || stats.lowCount > 0) {
        const parts = [];
        if (stats.emptyCount > 0) parts.push(`${stats.emptyCount} produk stok habis`);
        if (stats.lowCount > 0) parts.push(`${stats.lowCount} produk tersisa 1 pcs`);
        list.push({
          tone: 'urgent',
          title: 'Perhatian Stok Produk',
          desc: `Terdapat ${parts.join(' dan ')} di periode ${formatMonthLabel(state.activeMonth)}.`,
          actionsHtml: `<button type="button" class="btn-secondary small" data-filter-low="1">Lihat Stok Tipis</button>`
        });
      }

      if (!isProPlan() && md.products.length > PLAN_LIMITS.free.maxProducts) {
        const lockedCount = md.products.length - PLAN_LIMITS.free.maxProducts;
        list.push({
          tone: 'urgent',
          title: `${lockedCount} Produk Terkunci di Paket Free`,
          desc: `Paket berada di Free sehingga hanya 10 produk terakhir diakses yang aktif. Upgrade ke Pro untuk membuka seluruh ${md.products.length} produk.`,
          actionsHtml: `<button type="button" class="btn-primary small" data-open-upgrade="1">Upgrade ke Pro</button>`
        });
      } else if (!isProPlan() && isOwnerRole() && md.products.length === PLAN_LIMITS.free.maxProducts) {
        const qKey = `quota10_${activeTenant.id}_${state.activeMonth}`;
        if (!isNotifDismissed(qKey)) {
          list.push({
            tone: 'lime',
            title: `Kuota Produk Penuh (${PLAN_LIMITS.free.maxProducts}/${PLAN_LIMITS.free.maxProducts})`,
            desc: 'Batas 10 produk Paket Free telah tercapai. Upgrade ke Pro untuk menambah produk tanpa batas.',
            dismissKey: qKey,
            actionsHtml: `<button type="button" class="btn-primary small" data-open-upgrade="1">Upgrade ke Pro</button>`
          });
        }
      }
    }

    if (isOwnerRole()) {
      const curCalKey = currentMonthKey();
      const latestKey = Object.keys(state.months || {}).sort().pop() || '';
      const dayOfMonth = new Date().getDate();
      const needsNewMonth = !state.months[curCalKey] && curCalKey > latestKey;
      const startOfMonthOnOldTab = dayOfMonth <= 5 && state.activeMonth < curCalKey && !state.months[curCalKey];
      const nmKey = `newmonth_${activeTenant.id}_${curCalKey}`;
      if ((needsNewMonth || startOfMonthOnOldTab) && !isNotifDismissed(nmKey)) {
        list.push({
          tone: 'info',
          title: `Memasuki Bulan ${formatMonthLabel(curCalKey)}`,
          desc: 'Buat periode Bulan Baru sekarang agar sisa stok bulan lalu otomatis terbawa.',
          dismissKey: nmKey,
          actionsHtml: `<button type="button" class="btn-primary small" data-start-cal-month="${curCalKey}">Bulan Baru</button>`
        });
      }

      const days = getDaysRemaining();
      if (isProPlan() && days !== null && days >= 0 && days <= 7) {
        const expKey = `proexp_${activeTenant.id}_${todayISO()}`;
        if (!isNotifDismissed(expKey)) {
          list.push({
            tone: 'urgent',
            title: days === 0 ? 'Masa Aktif Pro Berakhir Hari Ini' : `Masa Aktif Pro Tersisa ${days} Hari`,
            desc: 'Perpanjang Paket Pro agar fitur unlimited produk, unduh laporan, multi usaha, dan multi user tidak terkunci.',
            dismissKey: expKey,
            actionsHtml: `<button type="button" class="btn-primary small" data-open-upgrade="1">Perpanjang Pro</button>`
          });
        }
      }

      const todayStr = todayISO();
      const staffToday = (state.activities || []).filter(
        (a) => !a.is_cancelled && a.actor_role === 'staff' && a.tx_date === todayStr
      );
      if (staffToday.length > 0) {
        const sKey = `staff_${activeTenant.id}_${staffToday[0].id}`;
        if (!isNotifDismissed(sKey)) {
          list.push({
            tone: 'info',
            title: `Aktivitas Staf Hari Ini (${staffToday.length})`,
            desc: `Terbaru: ${staffToday[0].title}.`,
            dismissKey: sKey,
            actionsHtml: `<button type="button" class="btn-secondary small" data-goto="cashflow">Lihat Riwayat</button>`
          });
        }
      }
    }

    return list;
  }

  function renderNotifications() {
    const badge = $('#notifCountBadge');
    const headCount = $('#notifHeaderCount');
    const listWrap = $('#notifListWrap');
    if (!badge || !listWrap) return;

    const items = buildNotificationsList();
    const count = items.length;

    if (count > 0) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.remove('hidden');
    } else {
      badge.textContent = '0';
      badge.classList.add('hidden');
    }
    if (headCount) headCount.textContent = String(count);

    if (count === 0) {
      listWrap.innerHTML = `<div class="notif-empty">Belum ada notifikasi baru saat ini.</div>`;
      return;
    }

    listWrap.innerHTML = items.map((it) => `
      <div class="notif-item ${it.tone || ''}">
        <div class="notif-item-top">
          <div class="notif-item-title">${escHtml(it.title)}</div>
          ${it.dismissKey ? `<button type="button" class="notif-dismiss-btn" data-dismiss-notif="${escHtml(it.dismissKey)}" title="Tutup notifikasi" aria-label="Tutup notifikasi">&times;</button>` : ''}
        </div>
        <div class="notif-item-desc">${escHtml(it.desc)}</div>
        ${it.actionsHtml ? `<div class="notif-item-actions">${it.actionsHtml}</div>` : ''}
      </div>
    `).join('');
  }

  function switchTab(tabName) {
    closeNotifPopover();
    closeExportMenu();
    closeStoreDropdown();
    if (isActiveTenantLocked() || !state) {
      renderLockedAccountScreen();
      return;
    }
    activeTab = tabName;
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
    $$('.nav-btn, .bnav-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tabName));
    window.scrollTo(0, 0);
    renderAll();
    refreshSharedStoreData(false);
  }

  function showToast(msg, actionLabel, actionCb) {
    const toast = $('#toast');
    clearTimeout(toastTimer);
    toast.innerHTML = `<span>${escHtml(msg)}</span>`;
    if (actionLabel && typeof actionCb === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => {
        actionCb();
        toast.classList.add('hidden');
      });
      toast.appendChild(btn);
    }
    toast.classList.remove('hidden');
    toastTimer = setTimeout(() => toast.classList.add('hidden'), actionLabel ? 5500 : 2800);
  }

  // ================= MODALS =================
  function openModal(id) { $(`#${id}`).classList.remove('hidden'); }
  function closeModal(id) {
    $(`#${id}`).classList.add('hidden');
    if (id === 'deleteMonthModal') stopDeleteMonthCountdown();
  }

  function openAccountModal() {
    if (isActiveTenantLocked() || !state) {
      renderLockedAccountScreen();
      return;
    }
    closeStoreDropdown();
    closeModal('settingsModal');
    $('#accEmailLabel').textContent = currentUser ? currentUser.email : '-';
    const pro = isProPlan();
    const days = getDaysRemaining();
    const planLabel = pro ? 'Pro' : 'Free';
    const roleTag = activeRole === 'staff' ? ' | Pengelola' : '';
    const expText = days !== null ? ` | Sisa ${Math.max(0, days)} hari` : '';
    $('#accProStar').classList.toggle('hidden', !pro);
    $('#accPlanLabel').textContent = `${planLabel}${expText}${roleTag}`;
    renderAccountStoreSwitcher();
    openModal('accountModal');
  }

  async function openSettingsModal() {
    if (isActiveTenantLocked() || !state) {
      renderLockedAccountScreen();
      return;
    }
    closeNotifPopover();
    closeStoreDropdown();
    closeModal('accountModal');
    $('#settingStoreName').value = state?.storeName || 'Usaha Saya';
    $('#settingStoreName').disabled = !isOwnerRole();
    $('#btnSaveStoreName').classList.toggle('hidden', !isOwnerRole());
    const canDeleteCurrent = isOwnerRole() && getOwnedMemberships().length > 1;
    const delStoreBtn = $('#btnOwnerDeleteStore');
    if (delStoreBtn) delStoreBtn.classList.toggle('hidden', !canDeleteCurrent);
    $('#btnLogout').textContent = 'Logout';
    openModal('settingsModal');
    await loadTenantMembers();
  }

  async function loadTenantMembers() {
    if (!sb || !activeTenant) return;
    const pro = isProPlan();
    const maxUsers = pro ? PLAN_LIMITS.pro.maxUsers : PLAN_LIMITS.free.maxUsers;
    const listEl = $('#staffList');
    listEl.innerHTML = `<div class="muted-text" style="font-size:0.8rem">Memuat user...</div>`;

    const { data, error } = await sb.rpc('tenant_list_members', { p_tenant_id: activeTenant.id });
    if (error) {
      tenantMembers = [{ user_id: currentUser?.id, email: currentUser?.email, full_name: currentUser?.email, role: activeRole }];
    } else {
      tenantMembers = data || [];
    }

    const activeUsersCount = pro ? tenantMembers.length : 1;
    const badge = $('#staffQuotaBadge');
    badge.textContent = `${activeUsersCount} / ${maxUsers} user`;
    badge.className = `sa-badge ${pro ? 'pro' : 'free'}`;

    listEl.innerHTML = tenantMembers.map((m) => {
      const isOwner = m.role === 'owner';
      const isPending = m.status === 'pending';
      const staffLockedOnFree = !isOwner && !pro;
      const canRemove = isOwnerRole() && !isOwner;
      const badgeCls = isOwner ? 'active' : (staffLockedOnFree ? 'expired' : (isPending ? 'pending' : 'free'));
      const badgeText = isOwner ? 'Pemilik' : (staffLockedOnFree ? 'Terkunci (Free)' : (isPending ? 'Menunggu' : 'Pengelola'));
      return `
        <div class="staff-row" ${staffLockedOnFree ? 'style="opacity:0.6"' : ''}>
          <div>
            <strong>${escHtml(m.full_name || m.email || '-')}</strong>
            <div class="muted-text" style="font-size:0.74rem">${escHtml(m.email || '')}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span class="sa-badge ${badgeCls}">${badgeText}</span>
            ${canRemove ? `<button type="button" class="mini-icon-btn danger" data-remove-staff="${m.user_id}" title="${isPending ? 'Batalkan undangan' : 'Hapus user'}">&times;</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    const canAdd = isOwnerRole() && pro && tenantMembers.length < maxUsers;
    $('#addStaffForm').classList.toggle('hidden', !canAdd);
    $('#staffUpgradeHint').classList.toggle('hidden', pro || !isOwnerRole());
  }

  function getOrderedCategories(monthData = null) {
    const savedOrder = Array.isArray(state?.categoryOrder) ? state.categoryOrder : [];
    const seen = new Set();
    const rawCats = [];
    const pushCat = (c) => {
      const clean = String(c || 'Umum').trim() || 'Umum';
      if (!seen.has(clean)) {
        seen.add(clean);
        rawCats.push(clean);
      }
    };

    if (monthData) {
      for (const p of (monthData.products || [])) pushCat(p.category);
    } else {
      for (const m of Object.values(state?.months || {})) {
        for (const p of (m.products || [])) pushCat(p.category);
      }
      for (const c of savedOrder) pushCat(c);
    }

    const rankMap = new Map();
    savedOrder.forEach((c, idx) => rankMap.set(String(c).toLowerCase(), idx));

    return [...rawCats].sort((a, b) => {
      const ra = rankMap.has(a.toLowerCase()) ? rankMap.get(a.toLowerCase()) : 99999;
      const rb = rankMap.has(b.toLowerCase()) ? rankMap.get(b.toLowerCase()) : 99999;
      if (ra !== rb) return ra - rb;
      return 0;
    });
  }

  function renderProductCategorySuggestions() {
    const dl = $('#categorySuggestions');
    const chipsWrap = $('#prodCategoryChips');
    const curVal = ($('#prodCategory')?.value || '').trim().toLowerCase();
    const allCats = getOrderedCategories(null);

    if (dl) {
      dl.innerHTML = allCats.map((c) => `<option value="${escHtml(c)}"></option>`).join('');
    }
    if (!chipsWrap) return;

    if (allCats.length === 0) {
      chipsWrap.innerHTML = '';
      chipsWrap.classList.add('hidden');
      return;
    }

    chipsWrap.classList.remove('hidden');
    chipsWrap.innerHTML = allCats.map((c) => {
      const isAct = curVal && c.toLowerCase() === curVal;
      return `<button type="button" class="cat-suggest-chip ${isAct ? 'active' : ''}" data-pick-cat-suggest="${escHtml(c)}">${escHtml(c)}</button>`;
    }).join('');
  }

  function openProductModal(product = null) {
    if (product && isProductLockedByFree(product)) {
      openUpgradeModal('Paket berada di Free: hanya 10 produk terakhir diakses yang dapat diubah. Upgrade ke Pro untuk membuka kembali seluruh produk Anda.');
      return;
    }
    if (!product && !isProPlan()) {
      const md = getActiveMonthData();
      if (md.products.length >= PLAN_LIMITS.free.maxProducts) {
        openUpgradeModal(`Paket Free terbatas maksimal ${PLAN_LIMITS.free.maxProducts} produk. Upgrade ke Pro untuk menambah produk tanpa batas.`);
        return;
      }
    }
    $('#productModalTitle').textContent = product ? 'Ubah Data Produk' : 'Tambah Produk Baru';
    $('#prodId').value = product ? product.id : '';
    $('#prodName').value = product ? product.name : '';
    $('#prodCategory').value = product ? product.category : '';
    $('#prodStor').value = product ? formatRpInputValue(product.stor, true) : '';
    $('#prodJual').value = product ? formatRpInputValue(product.jual, true) : '';
    $('#prodStokAwal').value = product ? product.stokAwal : '';
    $('#prodLaku').value = product ? product.laku : 0;
    renderProductCategorySuggestions();
    updateMarginPreview();
    openModal('productModal');
    setTimeout(() => $('#prodName').focus(), 40);
  }

  function updateMarginPreview() {
    const diff = parseRpInput($('#prodJual').value) - parseRpInput($('#prodStor').value);
    const isEditingSold = Boolean($('#prodId')?.value) && (Number($('#prodLaku')?.value) || 0) > 0;
    const snapHint = isEditingSold
      ? `<span style="display:block;font-size:0.74rem;margin-top:3px;opacity:0.82">Snapshot aktif: ubah harga hanya berlaku untuk penjualan berikutnya (omzet &amp; modal lama tetap terkunci).</span>`
      : '';
    $('#prodMarginPreview').innerHTML = `Estimasi laba per item: <strong>${formatRp(diff)}</strong>${snapHint}`;
  }

  function openRestockModal(productId) {
    const md = getActiveMonthData();
    if (!md) return;
    const p = md.products.find((item) => item.id === productId);
    if (!p) return;
    if (isProductLockedByFree(p)) {
      openUpgradeModal('Paket berada di Free: hanya 10 produk terakhir diakses yang aktif. Upgrade ke Pro untuk restock produk ini.');
      return;
    }
    $('#restockProdId').value = p.id;
    $('#restockProdName').textContent = p.name;
    $('#restockQty').value = '5';
    updateRestockPreview();
    openModal('restockModal');
    setTimeout(() => {
      const inp = $('#restockQty');
      if (inp) { inp.focus(); inp.select(); }
    }, 40);
  }

  function updateRestockPreview() {
    const pid = $('#restockProdId').value;
    const md = getActiveMonthData();
    const p = md ? md.products.find((item) => item.id === pid) : null;
    if (!p) return;
    const qty = Math.max(0, Math.round(Number($('#restockQty').value) || 0));
    const curSisa = Math.max(0, p.stokAwal - p.laku);
    const nextAwal = p.stokAwal + qty;
    const nextSisa = curSisa + qty;
    $('#restockDiffBox').innerHTML = `
      <div>
        <span>Stok Awal</span>
        <strong>${p.stokAwal} ${DIFF_ARROW_SVG} ${nextAwal}</strong>
      </div>
      <div>
        <span>Sisa Stok</span>
        <strong>${curSisa} ${DIFF_ARROW_SVG} ${nextSisa}</strong>
      </div>
    `;
    $$('[data-restock-preset]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.restockPreset) === qty);
    });
  }

  async function saveRestockFromForm() {
    const pid = $('#restockProdId').value;
    const qty = Math.max(1, Math.round(Number($('#restockQty').value) || 0));
    const md = getActiveMonthData();
    const p = md ? md.products.find((item) => item.id === pid) : null;
    if (!p || qty <= 0) return;

    const btn = $('#btnRestockSubmit');
    if (btn) btn.disabled = true;
    const beforeAwal = p.stokAwal;
    const nextAwal = beforeAwal + qty;
    const nowIso = new Date().toISOString();
    setSyncBadge('syncing', 'Menyimpan restock...');
    const { error } = await sb
      .from('products')
      .update({ stok_awal: nextAwal, last_accessed_at: nowIso, updated_at: nowIso })
      .eq('id', p.id)
      .eq('tenant_id', activeTenant.id);
    if (btn) btn.disabled = false;

    if (error) {
      setSyncBadge('error', 'Gagal sinkronisasi');
      showToast('Gagal menyimpan restock: ' + error.message);
      return;
    }
    p.stokAwal = nextAwal;
    p.lastAccessedAt = nowIso;
    recordActivity({
      monthId: md.id,
      actionType: 'restock',
      category: 'stok',
      targetId: p.id,
      title: `Restock: ${p.name}`,
      detail: `+${qty} pcs (stok awal ${beforeAwal} jadi ${nextAwal})`,
      qtyDelta: qty,
      beforeData: { productId: p.id, name: p.name, stokAwal: beforeAwal },
      afterData: { productId: p.id, name: p.name, stokAwal: nextAwal },
      txDate: todayISO()
    });
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    closeModal('restockModal');
    renderAll();
    showToast(`Restock +${qty} pcs untuk "${p.name}" tersimpan.`);
  }

  function openCashModal(tx = null) {
    if (tx && !isOwnerRole()) {
      showToast('Hanya Pemilik usaha yang dapat mengubah catatan transaksi.');
      return;
    }
    $('#cashForm').reset();
    $('#cashId').value = tx ? tx.id : '';
    $('#cashModalTitle').textContent = tx ? 'Ubah Transaksi' : 'Catat Transaksi';
    const typeVal = tx ? tx.type : 'out';
    const radio = document.querySelector(`input[name="cashType"][value="${typeVal}"]`);
    if (radio) radio.checked = true;
    $('#cashAmount').value = tx ? formatRpInputValue(tx.amount, false) : '';
    $('#cashDesc').value = tx ? tx.desc : '';
    $('#cashDate').value = tx && tx.date ? tx.date : todayISO();
    openModal('cashModal');
    setTimeout(() => $('#cashAmount').focus(), 40);
  }

  const MONTH_SHORT_NAMES = [
    'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
    'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'
  ];

  function renderNewMonthCalendar() {
    const yearEl = $('#newMonthYearDisplay');
    const gridEl = $('#newMonthGrid');
    const badgeEl = $('#newMonthSelectedLabel');
    const hiddenEl = $('#newMonthInput');
    if (!gridEl) return;

    if (yearEl) yearEl.textContent = String(newMonthPickerYear);
    if (hiddenEl) hiddenEl.value = newMonthPickerSelected;
    if (badgeEl) {
      const exists = Boolean(state?.months?.[newMonthPickerSelected]);
      badgeEl.textContent = formatMonthLabel(newMonthPickerSelected) + (exists ? ' (Sudah ada)' : '');
    }

    gridEl.innerHTML = MONTH_SHORT_NAMES.map((shortName, idx) => {
      const mStr = String(idx + 1).padStart(2, '0');
      const key = `${newMonthPickerYear}-${mStr}`;
      const isSelected = key === newMonthPickerSelected;
      const exists = Boolean(state?.months?.[key]);
      return `<button type="button" class="month-cal-btn${isSelected ? ' active' : ''}${exists ? ' exists' : ''}" data-pick-new-month="${key}" title="${formatMonthLabel(key)}${exists ? ' (sudah ada)' : ''}">${shortName}</button>`;
    }).join('');
  }

  function openNewMonthModal(prefillKey = '') {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik usaha yang dapat membuat bulan baru.');
      return;
    }
    let nextKey = prefillKey;
    if (!nextKey) {
      const [y, m] = state.activeMonth.split('-').map(Number);
      const nextDate = new Date(y, m, 1);
      nextKey = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}`;
    }
    newMonthPickerSelected = nextKey;
    newMonthPickerYear = parseInt(nextKey.split('-')[0], 10) || new Date().getFullYear();
    renderNewMonthCalendar();
    $('#carryOverStock').checked = true;
    openModal('newMonthModal');
  }

  function stopDeleteMonthCountdown() {
    if (deleteMonthTimer) {
      clearInterval(deleteMonthTimer);
      deleteMonthTimer = null;
    }
    deleteMonthCountdown = 0;
    deleteMonthUnlockedSig = '';
  }

  function openDeleteMonthModal() {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik usaha yang dapat menghapus periode bulan.');
      return;
    }
    const keys = Object.keys(state?.months || {}).sort().reverse();
    if (keys.length < 2) {
      showToast('Tidak dapat menghapus satu-satunya periode bulan di usaha ini.');
      return;
    }

    const sel = $('#delMonthSelect');
    sel.innerHTML = keys
      .map((k) => `<option value="${k}" ${k === state.activeMonth ? 'selected' : ''}>${formatMonthLabel(k)}</option>`)
      .join('');

    refreshDeleteMonthModalUI(true);
    openModal('deleteMonthModal');
  }

  function refreshDeleteMonthModalUI(resetInputs = false) {
    const key = $('#delMonthSelect')?.value;
    const md = key ? state?.months?.[key] : null;
    if (!md) return;

    const label = formatMonthLabel(key);
    const stats = computeMonthStats(md);
    const actCount = (state?.activities || []).filter((a) => a.month_id === md.id).length;
    const txCount = (md.cashflows || []).length;

    $('#delMonthExpectedLabel').textContent = label;
    $('#delMonthConfirmInput').placeholder = `Ketik: ${label}`;
    $('#delMonthWarningBox').innerHTML = `
      Anda akan menghapus permanen periode <strong>"${escHtml(label)}"</strong>.
      Seluruh data di bawah ini akan <strong>hilang selamanya</strong> dan tidak dapat dipulihkan:
      <div class="del-month-impact-grid">
        <div class="del-month-impact-item"><span>Produk</span><strong>${stats.productCount} jenis</strong></div>
        <div class="del-month-impact-item"><span>Transaksi Kas</span><strong>${txCount} catatan</strong></div>
        <div class="del-month-impact-item"><span>Riwayat Aktivitas</span><strong>${actCount} log</strong></div>
        <div class="del-month-impact-item"><span>Omzet Tercatat</span><strong>${formatRp(stats.omzet)}</strong></div>
      </div>
    `;

    if (resetInputs) {
      stopDeleteMonthCountdown();
      $('#delMonthAckCheck').checked = false;
      $('#delMonthConfirmInput').value = '';
      const errEl = $('#delMonthError');
      if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    }
    evaluateDeleteMonthReady();
  }

  function evaluateDeleteMonthReady() {
    const key = $('#delMonthSelect')?.value || '';
    const expected = key ? formatMonthLabel(key) : '';
    const ack = Boolean($('#delMonthAckCheck')?.checked);
    const typed = ($('#delMonthConfirmInput')?.value || '').trim();
    const okBtn = $('#btnDelMonthConfirmOk');
    if (!okBtn) return;

    const matches = Boolean(expected) && typed.toLowerCase() === expected.toLowerCase();
    const sig = `${key}|${expected.toLowerCase()}`;

    if (!ack || !matches) {
      stopDeleteMonthCountdown();
      okBtn.disabled = true;
      okBtn.textContent = 'Hapus Bulan Permanen';
      return;
    }

    // Already finished 3s safety wait for this exact selection
    if (deleteMonthUnlockedSig === sig && deleteMonthCountdown === 0 && !deleteMonthTimer) {
      okBtn.disabled = false;
      okBtn.textContent = 'Hapus Bulan Permanen';
      return;
    }

    // Countdown already ticking for this selection
    if (deleteMonthTimer && deleteMonthUnlockedSig === sig) return;

    stopDeleteMonthCountdown();
    deleteMonthUnlockedSig = sig;
    deleteMonthCountdown = 3;
    okBtn.disabled = true;
    okBtn.textContent = `Tunggu ${deleteMonthCountdown} dtk...`;

    deleteMonthTimer = setInterval(() => {
      deleteMonthCountdown -= 1;
      if (deleteMonthCountdown <= 0) {
        clearInterval(deleteMonthTimer);
        deleteMonthTimer = null;
        deleteMonthCountdown = 0;
        okBtn.disabled = false;
        okBtn.textContent = 'Hapus Bulan Permanen';
      } else {
        okBtn.textContent = `Tunggu ${deleteMonthCountdown} dtk...`;
      }
    }, 1000);
  }

  async function executeDeleteMonth(e) {
    e.preventDefault();
    if (!sb || !activeTenant || !isOwnerRole()) return;

    const key = $('#delMonthSelect')?.value;
    const md = key ? state?.months?.[key] : null;
    if (!md) return;

    const expected = formatMonthLabel(key);
    const typed = ($('#delMonthConfirmInput')?.value || '').trim();
    const ack = Boolean($('#delMonthAckCheck')?.checked);
    const errEl = $('#delMonthError');
    if (errEl) errEl.classList.add('hidden');

    if (!ack || typed.toLowerCase() !== expected.toLowerCase() || deleteMonthCountdown > 0 || deleteMonthTimer) {
      return;
    }

    const btn = $('#btnDelMonthConfirmOk');
    btn.disabled = true;
    btn.textContent = 'Menghapus...';

    flushPendingSoldUpdates();
    const { error } = await sb.rpc('owner_delete_month', {
      p_tenant_id: activeTenant.id,
      p_month_id: md.id,
      p_confirm_label: typed
    });

    if (error) {
      btn.disabled = false;
      btn.textContent = 'Hapus Bulan Permanen';
      if (errEl) {
        errEl.textContent = error.message || 'Gagal menghapus bulan.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    const deletedMonthId = md.id;
    delete state.months[key];
    if (Array.isArray(state.activities)) {
      state.activities = state.activities.filter((a) => a.month_id !== deletedMonthId);
    }

    const remainingKeys = Object.keys(state.months).sort();
    if (state.activeMonth === key && remainingKeys.length > 0) {
      state.activeMonth = remainingKeys[remainingKeys.length - 1];
    }
    if (remainingKeys.length > 0 && !remainingKeys.some((k) => k.startsWith(recapYear + '-'))) {
      recapYear = state.activeMonth.slice(0, 4);
    }

    stopDeleteMonthCountdown();
    closeModal('deleteMonthModal');
    renderAll(true);
    showToast(`Periode ${expected} berhasil dihapus permanen.`);
  }

  // ================= MUTATIONS (OPTIMISTIC + CLOUD SYNC) =================
  function updateStepConfirmUI() {
    if (!pendingStepConfirm) return;
    const md = getActiveMonthData();
    const p = md ? md.products.find((item) => item.id === pendingStepConfirm.productId) : null;
    if (!p) return;

    const { direction, maxQty } = pendingStepConfirm;
    let qty = Math.round(Number(pendingStepConfirm.qty) || 1);
    if (qty < 1) qty = 1;
    if (qty > maxQty) qty = maxQty;
    pendingStepConfirm.qty = qty;

    const curSisa = Math.max(0, p.stokAwal - p.laku);
    const nextLaku = p.laku + direction * qty;
    const nextSisa = Math.max(0, p.stokAwal - nextLaku);
    const isAdd = direction > 0;

    const lakuEl = $('#confirmDiffLaku');
    const sisaEl = $('#confirmDiffSisa');
    if (lakuEl) lakuEl.innerHTML = `${p.laku} ${DIFF_ARROW_SVG} ${nextLaku}`;
    if (sisaEl) sisaEl.innerHTML = `${curSisa} ${DIFF_ARROW_SVG} ${nextSisa}`;

    const inp = $('#confirmQtyInput');
    if (inp && Number(inp.value) !== qty) inp.value = String(qty);

    $$('[data-confirm-qty]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.confirmQty) === qty);
    });

    if (isAdd) {
      const defaultJual = Math.max(0, Number(p.jual) || 0);
      const unitStor = Math.max(0, Number(p.stor) || 0);
      const useCustom = Boolean(pendingStepConfirm.useCustomPrice);
      const effectiveUnitJual = useCustom
        ? Math.max(0, Math.round(Number(pendingStepConfirm.customUnitJual ?? defaultJual) || 0))
        : defaultJual;
      const isDifferentPrice = useCustom && effectiveUnitJual !== defaultJual;
      const totalOmzetTx = qty * effectiveUnitJual;
      const totalLabaTx = qty * (effectiveUnitJual - unitStor);

      const priceLabelEl = $('#confirmUnitPriceLabel');
      const priceValueEl = $('#confirmUnitPriceValue');
      const toggleBtn = $('#btnToggleCustomPrice');
      const editorEl = $('#confirmCustomPriceEditor');
      const summaryEl = $('#confirmPriceSummary');
      const noteEl = $('#confirmPriceNote');

      if (priceLabelEl) {
        priceLabelEl.textContent = isDifferentPrice ? 'Harga Khusus Transaksi Ini' : 'Harga Jual';
      }
      if (priceValueEl) {
        priceValueEl.textContent = `${formatRp(effectiveUnitJual)} / pcs`;
      }
      if (toggleBtn) {
        toggleBtn.textContent = useCustom ? 'Pakai Harga Normal' : 'Harga Khusus / Diskon';
        toggleBtn.classList.toggle('is-active', useCustom);
      }
      if (editorEl) {
        editorEl.classList.toggle('hidden', !useCustom);
      }
      if (summaryEl) {
        const profitCls = totalLabaTx >= 0 ? 'is-profit' : 'is-loss';
        const profitText = totalLabaTx >= 0
          ? `Laba +${formatRp(totalLabaTx)}`
          : `Di bawah modal (Rugi ${formatRp(totalLabaTx)})`;
        summaryEl.innerHTML = `Total (${qty} pcs): <strong>${formatRp(totalOmzetTx)}</strong> | <span class="${profitCls}">${profitText}</span>`;
      }
      if (noteEl) {
        noteEl.classList.toggle('hidden', !useCustom);
        noteEl.textContent = `Hanya untuk transaksi ini. Harga asli produk tetap ${formatRp(defaultJual)}.`;
      }
    }

    const okBtn = $('#btnConfirmStepOk');
    if (okBtn) {
      okBtn.textContent = isAdd ? `Ya, Tambah (+${qty})` : `Ya, Kurangi (-${qty})`;
      okBtn.className = isAdd ? 'btn-primary' : 'btn-danger-solid';
    }
  }

  function requestAdjustSold(productId, delta) {
    const md = getActiveMonthData();
    if (!md) return;
    const p = md.products.find((item) => item.id === productId);
    if (!p) return;
    if (isProductLockedByFree(p)) {
      openUpgradeModal('Paket berada di Free: hanya 10 produk terakhir diakses yang dapat digunakan. Upgrade ke Pro untuk membuka kembali seluruh produk Anda.');
      return;
    }

    const direction = delta > 0 ? 1 : -1;
    const curSisa = Math.max(0, p.stokAwal - p.laku);
    const maxQty = direction > 0 ? curSisa : p.laku;

    if (direction < 0 && maxQty <= 0) return;
    if (direction > 0 && maxQty <= 0) {
      showToast(`Stok ${p.name} sudah habis!`, 'Restock', () => openRestockModal(p.id));
      return;
    }

    const isAdd = direction > 0;
    const presets = [1, 2, 5, 10].filter((v) => v <= maxQty);
    const defaultJual = Math.max(0, Number(p.jual) || 0);

    pendingCustomConfirm = null;
    pendingStepConfirm = {
      productId,
      direction,
      qty: 1,
      maxQty,
      useCustomPrice: false,
      customUnitJual: defaultJual
    };
    $('#confirmStepTitle').textContent = isAdd ? 'Tambah Barang Laku?' : 'Kurangi Barang Laku?';
    $('#confirmStepBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(p.name)}</div>
      <div class="confirm-diff-box">
        <div>
          <span>Barang Laku</span>
          <strong id="confirmDiffLaku"></strong>
        </div>
        <div>
          <span>Sisa Stok</span>
          <strong id="confirmDiffSisa"></strong>
        </div>
      </div>
      ${maxQty > 1 ? `
        <div class="confirm-qty-box">
          <span class="confirm-qty-label">Jumlah (maks. ${maxQty} pcs)</span>
          <div class="confirm-qty-controls">
            <div class="qty-chip-row" style="margin-top:0">
              ${presets.map((v) => `<button type="button" class="qty-chip ${v === 1 ? 'active' : ''}" data-confirm-qty="${v}">${isAdd ? '+' : '-'}${v}</button>`).join('')}
            </div>
            <input type="number" inputmode="numeric" id="confirmQtyInput" class="confirm-qty-input" min="1" max="${maxQty}" value="1" aria-label="Jumlah pcs" />
          </div>
        </div>
      ` : ''}
      ${isAdd ? `
        <div class="confirm-price-box">
          <div class="confirm-price-head">
            <div class="confirm-price-current">
              <span id="confirmUnitPriceLabel">Harga Jual</span>
              <strong id="confirmUnitPriceValue">${formatRp(defaultJual)} / pcs</strong>
            </div>
            <button type="button" class="custom-price-toggle-btn" id="btnToggleCustomPrice" data-toggle-custom-price="1">Harga Khusus / Diskon</button>
          </div>
          <div class="custom-price-editor hidden" id="confirmCustomPriceEditor">
            <label class="custom-price-input-wrap" for="confirmCustomPriceInput">
              <span class="custom-price-prefix">Rp</span>
              <input type="text" inputmode="numeric" id="confirmCustomPriceInput" class="custom-price-input" value="${formatRpInputValue(defaultJual, true)}" placeholder="0" autocomplete="off" aria-label="Harga khusus per pcs" />
              <span class="custom-price-suffix">/ pcs</span>
            </label>
          </div>
          <div class="confirm-price-summary" id="confirmPriceSummary"></div>
          <div class="confirm-price-note hidden" id="confirmPriceNote"></div>
        </div>
      ` : ''}
    `;
    updateStepConfirmUI();
    openModal('confirmStepModal');
    setTimeout(() => $('#btnConfirmStepOk').focus(), 30);
  }

  let saleSuccessTimer = null;

  function triggerSaleSuccessAnimation() {
    const overlay = $('#saleSuccessOverlay');
    const confettiLayer = $('#saleConfettiLayer');
    if (!overlay || !confettiLayer) return;

    if (saleSuccessTimer) {
      clearTimeout(saleSuccessTimer);
      saleSuccessTimer = null;
    }

    // Reset animations cleanly for back-to-back sales
    overlay.classList.add('hidden');
    confettiLayer.innerHTML = '';

    const palette = ['#DDF759', '#92F65B', '#3CD1C1', '#FF7A59', '#FFD166', '#60A5FA'];
    const count = 26;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < count; i += 1) {
      const piece = document.createElement('span');
      piece.className = 'sale-confetti-piece';
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.28;
      const dist = 78 + Math.random() * 88;
      const dx = Math.round(Math.cos(angle) * dist);
      const dy = Math.round(Math.sin(angle) * dist - 22);
      const rot = Math.round((Math.random() > 0.5 ? 1 : -1) * (180 + Math.random() * 260));
      const delay = (Math.random() * 0.08).toFixed(3);
      const dur = (0.9 + Math.random() * 0.3).toFixed(3);
      const isDot = i % 4 === 0;
      piece.style.setProperty('--dx', `${dx}px`);
      piece.style.setProperty('--dy', `${dy}px`);
      piece.style.setProperty('--rot', `${rot}deg`);
      piece.style.setProperty('--delay', `${delay}s`);
      piece.style.setProperty('--dur', `${dur}s`);
      piece.style.setProperty('--color', palette[i % palette.length]);
      piece.style.setProperty('--w', isDot ? '7px' : `${8 + Math.round(Math.random() * 4)}px`);
      piece.style.setProperty('--h', isDot ? '7px' : `${4 + Math.round(Math.random() * 2)}px`);
      piece.style.setProperty('--radius', isDot ? '999px' : '2px');
      frag.appendChild(piece);
    }
    confettiLayer.appendChild(frag);

    // Force reflow so CSS keyframe animations restart reliably
    void overlay.offsetWidth;
    overlay.classList.remove('hidden');

    saleSuccessTimer = setTimeout(() => {
      overlay.classList.add('hidden');
      confettiLayer.innerHTML = '';
      saleSuccessTimer = null;
    }, 1360);
  }

  function adjustSold(productId, delta, customUnitJual = null) {
    const md = getActiveMonthData();
    if (!md) return;
    const p = md.products.find((item) => item.id === productId);
    if (!p) return;

    const lakuBefore = p.laku;
    const nextLaku = lakuBefore + delta;
    if (nextLaku < 0 || nextLaku > p.stokAwal) return;

    const prevLocked = getProductLockedTotals(p);
    const omzetBefore = prevLocked.totalOmzet;
    const modalBefore = prevLocked.totalStor;
    const isAdd = delta > 0;
    const absQty = Math.abs(delta);
    const defaultJual = Math.max(0, Number(p.jual) || 0);
    const hasCustomPrice = isAdd
      && customUnitJual !== null
      && customUnitJual !== undefined
      && Number.isFinite(Number(customUnitJual))
      && Math.max(0, Math.round(Number(customUnitJual))) !== defaultJual;
    const unitJual = hasCustomPrice ? Math.max(0, Math.round(Number(customUnitJual))) : defaultJual;
    const unitStor = Math.max(0, Number(p.stor) || 0);

    let deltaOmzet = 0;
    let deltaModal = 0;
    if (isAdd) {
      deltaOmzet = absQty * unitJual;
      deltaModal = absQty * unitStor;
    } else {
      const { reduceOmzet, reduceModal } = computeSaleReductionDeltas(md.id, p, absQty);
      deltaOmzet = -reduceOmzet;
      deltaModal = -reduceModal;
    }

    const nowIso = new Date().toISOString();
    p.laku = nextLaku;
    p.omzetTerkunci = nextLaku === 0 ? 0 : Math.max(0, omzetBefore + deltaOmzet);
    p.modalTerkunci = nextLaku === 0 ? 0 : Math.max(0, modalBefore + deltaModal);
    p.lastAccessedAt = nowIso;

    const nextSisa = Math.max(0, p.stokAwal - nextLaku);
    const customTag = hasCustomPrice ? ` [Harga Khusus, normal ${formatRp(defaultJual)}]` : '';
    const priceNote = isAdd ? ` @ ${formatRp(unitJual)}${customTag}` : '';
    recordActivity({
      monthId: md.id,
      actionType: isAdd ? 'sale_add' : 'sale_sub',
      category: 'stok',
      targetId: p.id,
      title: isAdd ? `Barang Laku: ${p.name}` : `Kurangi Laku: ${p.name}`,
      detail: `${isAdd ? '+' : '-'}${absQty} pcs${priceNote} (${lakuBefore} jadi ${nextLaku} laku, sisa ${nextSisa})`,
      amountDelta: deltaOmzet,
      qtyDelta: delta,
      beforeData: {
        productId: p.id,
        name: p.name,
        category: p.category,
        stor: unitStor,
        jual: defaultJual,
        stokAwal: p.stokAwal,
        laku: lakuBefore,
        omzetTerkunci: omzetBefore,
        modalTerkunci: modalBefore
      },
      afterData: {
        productId: p.id,
        name: p.name,
        category: p.category,
        stor: unitStor,
        jual: defaultJual,
        snapUnitStor: unitStor,
        snapUnitJual: unitJual,
        isCustomPrice: hasCustomPrice,
        normalUnitJual: defaultJual,
        deltaOmzet,
        deltaModal,
        stokAwal: p.stokAwal,
        laku: nextLaku,
        omzetTerkunci: p.omzetTerkunci,
        modalTerkunci: p.modalTerkunci
      },
      txDate: todayISO()
    });
    saveWorkspaceCache();
    renderAll();
    if (isAdd) triggerSaleSuccessAnimation();

    // Debounced cloud sync per product (200ms) + safe flush on tab hide/close
    setSyncBadge('syncing', 'Menyimpan ke cloud...');
    pendingSoldUpdates.set(productId, {
      laku: p.laku,
      omzetTerkunci: p.omzetTerkunci,
      modalTerkunci: p.modalTerkunci,
      lastAccessedAt: nowIso
    });
    clearTimeout(soldSyncTimers.get(productId));
    soldSyncTimers.set(productId, setTimeout(async () => {
      const snapPayload = pendingSoldUpdates.get(productId) || {
        laku: p.laku,
        omzetTerkunci: p.omzetTerkunci,
        modalTerkunci: p.modalTerkunci,
        lastAccessedAt: p.lastAccessedAt || new Date().toISOString()
      };
      pendingSoldUpdates.delete(productId);
      soldSyncTimers.delete(productId);
      const ts = new Date().toISOString();
      const { error } = await sb
        .from('products')
        .update({
          barang_laku: snapPayload.laku,
          omzet_terkunci: snapPayload.omzetTerkunci,
          modal_terkunci: snapPayload.modalTerkunci,
          last_accessed_at: snapPayload.lastAccessedAt || ts,
          updated_at: ts
        })
        .eq('id', productId)
        .eq('tenant_id', activeTenant.id);
      if (error) {
        showToast('Gagal menyimpan perubahan: ' + error.message);
        setSyncBadge('error', 'Gagal sinkronisasi');
      } else {
        setSyncBadge('', 'Tersinkronisasi ke cloud');
      }
    }, 200));
  }

  async function saveProductFromForm() {
    const id = $('#prodId').value;
    const name = $('#prodName').value.trim();
    const category = $('#prodCategory').value.trim() || 'Umum';
    const stor = parseRpInput($('#prodStor').value);
    const jual = parseRpInput($('#prodJual').value);
    const stokAwal = Math.max(0, Math.round(Number($('#prodStokAwal').value) || 0));
    let laku = Math.max(0, Math.round(Number($('#prodLaku').value) || 0));

    if (!name) return;
    if (laku > stokAwal) laku = stokAwal;

    const md = getActiveMonthData();

    setSyncBadge('syncing', 'Menyimpan ke cloud...');
    if (id) {
      if (soldSyncTimers.has(id)) {
        clearTimeout(soldSyncTimers.get(id));
        soldSyncTimers.delete(id);
      }
      pendingSoldUpdates.delete(id);

      const ex = md.products.find((p) => p.id === id);
      const prevLocked = ex ? getProductLockedTotals(ex) : { totalOmzet: 0, totalStor: 0 };
      const beforeSnap = ex
        ? { ...ex, omzetTerkunci: prevLocked.totalOmzet, modalTerkunci: prevLocked.totalStor }
        : null;

      let nextOmzetTerkunci = laku * jual;
      let nextModalTerkunci = laku * stor;
      if (beforeSnap) {
        if (laku === 0) {
          nextOmzetTerkunci = 0;
          nextModalTerkunci = 0;
        } else if (laku === beforeSnap.laku) {
          // Price Snapshot: changing Harga Modal / Harga Jual preserves locked historical totals
          nextOmzetTerkunci = prevLocked.totalOmzet;
          nextModalTerkunci = prevLocked.totalStor;
        } else if (laku > beforeSnap.laku) {
          const added = laku - beforeSnap.laku;
          nextOmzetTerkunci = prevLocked.totalOmzet + added * jual;
          nextModalTerkunci = prevLocked.totalStor + added * stor;
        } else {
          const removedQty = beforeSnap.laku - laku;
          const { reduceOmzet, reduceModal } = computeSaleReductionDeltas(md.id, beforeSnap, removedQty);
          nextOmzetTerkunci = Math.max(0, prevLocked.totalOmzet - reduceOmzet);
          nextModalTerkunci = Math.max(0, prevLocked.totalStor - reduceModal);
        }
      }

      const nowIso = new Date().toISOString();
      const { error } = await sb
        .from('products')
        .update({
          name,
          category,
          harga_stor: stor,
          harga_jual: jual,
          stok_awal: stokAwal,
          barang_laku: laku,
          omzet_terkunci: nextOmzetTerkunci,
          modal_terkunci: nextModalTerkunci,
          last_accessed_at: nowIso,
          updated_at: nowIso
        })
        .eq('id', id)
        .eq('tenant_id', activeTenant.id);
      if (error) {
        showToast('Gagal mengubah produk: ' + error.message);
        setSyncBadge('error', 'Gagal sinkronisasi');
        return;
      }
      if (ex) {
        Object.assign(ex, {
          name,
          category,
          stor,
          jual,
          stokAwal,
          laku,
          omzetTerkunci: nextOmzetTerkunci,
          modalTerkunci: nextModalTerkunci,
          lastAccessedAt: nowIso
        });
      }
      const changes = [];
      if (beforeSnap) {
        if (beforeSnap.name !== name) changes.push(`nama`);
        if ((beforeSnap.category || 'Umum') !== category) changes.push(`kategori`);
        if (beforeSnap.stor !== stor) changes.push(`harga modal ${formatRp(stor)}`);
        if (beforeSnap.jual !== jual) changes.push(`harga jual ${formatRp(jual)}`);
        if (beforeSnap.stokAwal !== stokAwal) changes.push(`stok awal ${beforeSnap.stokAwal} jadi ${stokAwal}`);
        if (beforeSnap.laku !== laku) changes.push(`laku ${beforeSnap.laku} jadi ${laku}`);
      }
      recordActivity({
        monthId: md.id,
        actionType: 'product_update',
        category: 'stok',
        targetId: id,
        title: `Ubah Produk: ${name}`,
        detail: changes.length ? `Diubah: ${changes.join(', ')}` : 'Data produk diperbarui',
        beforeData: beforeSnap,
        afterData: {
          id,
          name,
          category,
          stor,
          jual,
          stokAwal,
          laku,
          omzetTerkunci: nextOmzetTerkunci,
          modalTerkunci: nextModalTerkunci,
          sortOrder: ex?.sortOrder || 0
        },
        txDate: todayISO()
      });
      showToast(`"${name}" diperbarui.`);
    } else {
      const initOmzet = laku * jual;
      const initModal = laku * stor;
      const { data, error } = await sb
        .from('products')
        .insert({
          tenant_id: activeTenant.id,
          month_id: md.id,
          name, category,
          harga_stor: stor,
          harga_jual: jual,
          stok_awal: stokAwal,
          barang_laku: laku,
          omzet_terkunci: initOmzet,
          modal_terkunci: initModal,
          sort_order: md.products.length
        })
        .select()
        .single();
      if (error) {
        setSyncBadge('', 'Tersinkronisasi ke cloud');
        if (/Upgrade ke Pro/i.test(error.message || '')) {
          closeModal('productModal');
          openUpgradeModal(error.message);
        } else {
          showToast('Gagal menambah produk: ' + error.message);
        }
        return;
      }
      const created = {
        id: data.id,
        name,
        category,
        stor,
        jual,
        stokAwal,
        laku,
        omzetTerkunci: data.omzet_terkunci ?? initOmzet,
        modalTerkunci: data.modal_terkunci ?? initModal,
        sortOrder: data.sort_order,
        lastAccessedAt: data.last_accessed_at || data.updated_at || new Date().toISOString()
      };
      md.products.push(created);
      recordActivity({
        monthId: md.id,
        actionType: 'product_create',
        category: 'stok',
        targetId: data.id,
        title: `Produk Baru: ${name}`,
        detail: `Kategori ${category} | Stok awal ${stokAwal} pcs | Jual ${formatRp(jual)}`,
        qtyDelta: stokAwal,
        afterData: created,
        txDate: todayISO()
      });
      showToast(`"${name}" ditambahkan.`);
    }
    if (state) {
      if (!Array.isArray(state.categoryOrder)) state.categoryOrder = [];
      if (!state.categoryOrder.some((c) => String(c).toLowerCase() === category.toLowerCase())) {
        state.categoryOrder.push(category);
        if (isOwnerRole() && activeTenant) {
          activeTenant.category_order = state.categoryOrder;
          sb.from('tenants').update({ category_order: state.categoryOrder }).eq('id', activeTenant.id).then(() => {});
        }
      }
    }
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    closeModal('productModal');
    renderAll();
  }

  function deleteProduct(productId) {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik usaha yang dapat menghapus produk.');
      return;
    }
    const md = getActiveMonthData();
    const removed = md ? md.products.find((item) => item.id === productId) : null;
    if (!removed) return;

    pendingStepConfirm = null;
    pendingCustomConfirm = () => executeDeleteProduct(productId);
    $('#confirmStepTitle').textContent = 'Hapus Produk?';
    $('#confirmStepBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(removed.name)}</div>
      <p class="muted-text" style="margin:0;line-height:1.5">Produk ini akan dihapus dari daftar bulan <strong>${formatMonthLabel(state.activeMonth)}</strong>.</p>
    `;
    const okBtn = $('#btnConfirmStepOk');
    okBtn.textContent = 'Ya, Hapus';
    okBtn.className = 'btn-danger-solid';
    openModal('confirmStepModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  async function executeDeleteProduct(productId) {
    const md = getActiveMonthData();
    const idx = md.products.findIndex((item) => item.id === productId);
    if (idx === -1) return;

    if (soldSyncTimers.has(productId)) {
      clearTimeout(soldSyncTimers.get(productId));
      soldSyncTimers.delete(productId);
    }
    pendingSoldUpdates.delete(productId);

    const removed = md.products[idx];
    const removedLocked = getProductLockedTotals(removed);
    removed.omzetTerkunci = removedLocked.totalOmzet;
    removed.modalTerkunci = removedLocked.totalStor;
    md.products.splice(idx, 1);
    lastDeletedProduct = { monthKey: state.activeMonth, monthId: md.id, index: idx, product: removed };
    renderAll();

    setSyncBadge('syncing', 'Menghapus...');
    const { error } = await sb.from('products').delete().eq('id', productId).eq('tenant_id', activeTenant.id);
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    if (error) {
      md.products.splice(idx, 0, removed);
      renderAll();
      showToast('Gagal menghapus: ' + error.message);
      return;
    }

    recordActivity({
      monthId: md.id,
      actionType: 'product_delete',
      category: 'stok',
      targetId: removed.id,
      title: `Hapus Produk: ${removed.name}`,
      detail: `Kategori ${removed.category || 'Umum'} | Stok awal ${removed.stokAwal}, laku ${removed.laku}`,
      beforeData: { ...removed, monthId: md.id },
      txDate: todayISO()
    });

    showToast(`"${removed.name}" dihapus.`, 'Batalkan', async () => {
      if (!lastDeletedProduct || !state.months[lastDeletedProduct.monthKey]) return;
      const target = lastDeletedProduct;
      lastDeletedProduct = null;
      const list = state.months[target.monthKey].products;

      setSyncBadge('syncing', 'Mengembalikan...');
      const p = target.product;
      const pLocked = getProductLockedTotals(p);
      const { data, error: insErr } = await sb.from('products').insert({
        tenant_id: activeTenant.id,
        month_id: target.monthId,
        name: p.name,
        category: p.category,
        harga_stor: p.stor,
        harga_jual: p.jual,
        stok_awal: p.stokAwal,
        barang_laku: p.laku,
        omzet_terkunci: pLocked.totalOmzet,
        modal_terkunci: pLocked.totalStor,
        sort_order: p.sortOrder || target.index
      }).select().single();
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (!insErr && data) {
        list.splice(target.index, 0, {
          ...p,
          id: data.id,
          omzetTerkunci: data.omzet_terkunci ?? pLocked.totalOmzet,
          modalTerkunci: data.modal_terkunci ?? pLocked.totalStor
        });
        renderAll();
        showToast('Produk dikembalikan.');
      }
    });
  }

  async function saveCashflowFromForm() {
    const id = ($('#cashId').value || '').trim();
    const type = document.querySelector('input[name="cashType"]:checked').value;
    const amount = parseRpInput($('#cashAmount').value);
    const desc = $('#cashDesc').value.trim();
    const date = $('#cashDate').value || todayISO();
    if (!amount || !desc) {
      showToast('Nominal dan keterangan wajib diisi.');
      return;
    }

    const md = getActiveMonthData();
    if (!md.cashflows) md.cashflows = [];

    setSyncBadge('syncing', 'Menyimpan...');
    if (id) {
      if (!isOwnerRole()) {
        showToast('Hanya Pemilik usaha yang dapat mengubah catatan transaksi.');
        return;
      }
      const ex = md.cashflows.find((t) => t.id === id);
      const beforeTx = ex ? { ...ex } : null;
      const { error } = await sb
        .from('cashflows')
        .update({ type, amount, description: desc, tx_date: date })
        .eq('id', id)
        .eq('tenant_id', activeTenant.id);
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (error) {
        showToast('Gagal mengubah transaksi: ' + error.message);
        return;
      }
      if (ex) Object.assign(ex, { type, amount, desc, date });
      const prevSigned = beforeTx ? (beforeTx.type === 'in' ? beforeTx.amount : -beforeTx.amount) : 0;
      const nextSigned = type === 'in' ? amount : -amount;
      recordActivity({
        monthId: md.id,
        actionType: 'cashflow_update',
        category: 'transaksi',
        targetId: id,
        title: `Ubah Transaksi: ${desc}`,
        detail: `${type === 'in' ? 'Pemasukan' : 'Pengeluaran'} ${formatRp(amount)} | Tanggal ${formatDateID(date)}`,
        amountDelta: nextSigned - prevSigned,
        beforeData: beforeTx,
        afterData: { id, type, amount, desc, date },
        txDate: date
      });
      closeModal('cashModal');
      renderAll();
      showToast('Catatan transaksi diperbarui.');
      return;
    }

    const { data, error } = await sb
      .from('cashflows')
      .insert({ tenant_id: activeTenant.id, month_id: md.id, type, amount, description: desc, tx_date: date })
      .select()
      .single();
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    if (error) {
      showToast('Gagal menyimpan transaksi: ' + error.message);
      return;
    }
    const createdTx = { id: data.id, type, amount, desc, date };
    md.cashflows.push(createdTx);
    recordActivity({
      monthId: md.id,
      actionType: 'cashflow_create',
      category: 'transaksi',
      targetId: data.id,
      title: desc,
      detail: `${type === 'in' ? 'Pemasukan' : 'Pengeluaran'} | Tanggal ${formatDateID(date)}`,
      amountDelta: type === 'in' ? amount : -amount,
      afterData: createdTx,
      txDate: date
    });
    closeModal('cashModal');
    renderAll();
    showToast('Catatan transaksi tersimpan.');
  }

  function requestDeleteCashflow(txId) {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik usaha yang dapat menghapus catatan transaksi.');
      return;
    }
    const md = getActiveMonthData();
    const tx = md ? (md.cashflows || []).find((t) => t.id === txId) : null;
    if (!tx) return;

    pendingStepConfirm = null;
    pendingCustomConfirm = () => executeDeleteCashflow(txId);
    $('#confirmStepTitle').textContent = 'Hapus Catatan Transaksi?';
    $('#confirmStepBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(tx.desc)}</div>
      <div class="confirm-diff-box">
        <div>
          <span>Jenis</span>
          <strong>${tx.type === 'in' ? 'Pemasukan' : 'Pengeluaran'}</strong>
        </div>
        <div>
          <span>Nominal</span>
          <strong>${formatRp(tx.amount)}</strong>
        </div>
      </div>
    `;
    const okBtn = $('#btnConfirmStepOk');
    okBtn.textContent = 'Ya, Hapus';
    okBtn.className = 'btn-danger-solid';
    openModal('confirmStepModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  async function executeDeleteCashflow(txId) {
    const md = getActiveMonthData();
    const prev = [...(md.cashflows || [])];
    const removed = prev.find((t) => t.id === txId);
    if (!removed) return;

    md.cashflows = prev.filter((t) => t.id !== txId);
    lastDeletedCashflow = { monthKey: state.activeMonth, monthId: md.id, tx: removed };
    renderAll();

    setSyncBadge('syncing', 'Menghapus...');
    const { error } = await sb.from('cashflows').delete().eq('id', txId).eq('tenant_id', activeTenant.id);
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    if (error) {
      md.cashflows = prev;
      renderAll();
      showToast('Gagal menghapus transaksi: ' + error.message);
      return;
    }

    recordActivity({
      monthId: md.id,
      actionType: 'cashflow_delete',
      category: 'transaksi',
      targetId: removed.id,
      title: `Hapus Transaksi: ${removed.desc}`,
      detail: `${removed.type === 'in' ? 'Pemasukan' : 'Pengeluaran'} ${formatRp(removed.amount)}`,
      amountDelta: removed.type === 'in' ? -removed.amount : removed.amount,
      beforeData: { ...removed, monthId: md.id },
      txDate: removed.date || todayISO()
    });

    showToast('Catatan transaksi dihapus.', 'Batalkan', async () => {
      if (!lastDeletedCashflow || !state.months[lastDeletedCashflow.monthKey]) return;
      const target = lastDeletedCashflow;
      lastDeletedCashflow = null;
      const t = target.tx;
      setSyncBadge('syncing', 'Mengembalikan...');
      const { data, error: insErr } = await sb
        .from('cashflows')
        .insert({
          tenant_id: activeTenant.id,
          month_id: target.monthId,
          type: t.type,
          amount: t.amount,
          description: t.desc,
          tx_date: t.date || todayISO()
        })
        .select()
        .single();
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (!insErr && data) {
        state.months[target.monthKey].cashflows.push({
          id: data.id,
          type: t.type,
          amount: t.amount,
          desc: t.desc,
          date: t.date
        });
        renderAll();
        showToast('Catatan transaksi dikembalikan.');
      }
    });
  }

  async function createNewMonth(key, carry) {
    if (state.months[key]) {
      state.activeMonth = key;
      closeModal('newMonthModal');
      renderAll();
      showToast(`Berpindah ke ${formatMonthLabel(key)} (sudah ada).`);
      return;
    }

    const source = getActiveMonthData();
    const accessibleSet = getAccessibleProductIds(source);
    const sourceProducts = accessibleSet
      ? source.products.filter((p) => accessibleSet.has(p.id))
      : source.products;
    const prepared = sourceProducts.map((p, idx) => ({
      name: p.name,
      category: p.category,
      stor: p.stor,
      jual: p.jual,
      stokAwal: carry ? Math.max(0, p.stokAwal - p.laku) : p.stokAwal,
      laku: 0,
      sortOrder: idx
    }));

    setSyncBadge('syncing', 'Membuat bulan...');
    const { data: monthRow, error: mErr } = await sb
      .from('months')
      .insert({ tenant_id: activeTenant.id, month_key: key })
      .select()
      .single();
    if (mErr) {
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (/Upgrade ke Pro/i.test(mErr.message || '')) {
        closeModal('newMonthModal');
        openUpgradeModal(mErr.message);
      } else {
        showToast('Gagal membuat bulan baru: ' + mErr.message);
      }
      return;
    }

    let insertedProducts = [];
    if (prepared.length > 0) {
      const { data: pRows, error: pErr } = await sb
        .from('products')
        .insert(prepared.map((p) => ({
          tenant_id: activeTenant.id,
          month_id: monthRow.id,
          name: p.name,
          category: p.category,
          harga_stor: p.stor,
          harga_jual: p.jual,
          stok_awal: p.stokAwal,
          barang_laku: 0,
          omzet_terkunci: 0,
          modal_terkunci: 0,
          sort_order: p.sortOrder
        })))
        .select();
      if (pErr) {
        showToast('Bulan dibuat, tetapi produk gagal disalin: ' + pErr.message);
      } else {
        insertedProducts = (pRows || []).map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          stor: p.harga_stor,
          jual: p.harga_jual,
          stokAwal: p.stok_awal,
          laku: p.barang_laku,
          omzetTerkunci: p.omzet_terkunci ?? 0,
          modalTerkunci: p.modal_terkunci ?? 0,
          sortOrder: p.sort_order,
          lastAccessedAt: p.last_accessed_at || p.updated_at || p.created_at || ''
        }));
      }
    }

    state.months[key] = {
      id: monthRow.id,
      products: insertedProducts,
      cashflows: [],
      storPaid: false,
      storPaidAt: null
    };
    state.activeMonth = key;
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    closeModal('newMonthModal');
    renderAll(true);
    showToast(`Bulan baru ${formatMonthLabel(key)} siap digunakan!`);
  }

  async function renameStore(newName) {
    const clean = newName.trim();
    if (!clean) return;
    const oldName = activeTenant?.name || state.storeName || 'Usaha Saya';
    if (oldName === clean) {
      closeModal('accountModal');
      closeModal('settingsModal');
      return;
    }
    state.storeName = clean;
    if (activeTenant) {
      setSyncBadge('syncing', 'Menyimpan...');
      const { error } = await sb
        .from('tenants')
        .update({ name: clean, updated_at: new Date().toISOString() })
        .eq('id', activeTenant.id);
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (error) {
        state.storeName = oldName;
        showToast('Gagal mengubah nama usaha: ' + error.message);
        return;
      }
      activeTenant.name = clean;
      const m = userMemberships.find((x) => x.tenant && x.tenant.id === activeTenant.id);
      if (m) m.tenant.name = clean;
      recordActivity({
        monthId: null,
        actionType: 'store_rename',
        category: 'lainnya',
        targetId: activeTenant.id,
        title: 'Ubah Nama Usaha',
        detail: `Dari "${oldName}" menjadi "${clean}"`,
        beforeData: { name: oldName },
        afterData: { name: clean },
        txDate: todayISO()
      });
    }
    closeModal('accountModal');
    closeModal('settingsModal');
    renderAll(true);
    showToast('Nama usaha diperbarui.');
  }

  function isActivityCancelled(act) {
    return Boolean(act && act.is_cancelled);
  }

  function canCancelActivity(act) {
    if (!act || isActivityCancelled(act)) return false;
    if (act.action_type === 'month_create' || act.action_type === 'month_delete') return false;
    if (isOwnerRole()) return true;
    return Boolean(currentUser && act.actor_id === currentUser.id && act.actor_role === 'staff');
  }

  function canRestoreActivity(act) {
    if (!act || !isActivityCancelled(act)) return false;
    if (isOwnerRole()) return true;
    if (act.cancelled_by_role === 'owner') return false;
    return Boolean(currentUser && act.actor_id === currentUser.id && act.actor_role === 'staff');
  }

  function describeActivityCancel(act) {
    const qty = Math.abs(Number(act.qty_delta) || 0);
    const statusLabel = isOwnerRole() ? 'Dibatalkan oleh Pemilik' : 'Dibatalkan oleh Staf';
    let impact = 'Data terkait akan dikembalikan seperti sebelum aktivitas ini.';
    switch (act.action_type) {
      case 'sale_add':
        impact = `Barang laku dikurangi kembali ${qty} pcs dan sisa stok bertambah ${qty} pcs.`;
        break;
      case 'sale_sub':
        impact = `Barang laku ditambah kembali ${qty} pcs dan sisa stok berkurang ${qty} pcs.`;
        break;
      case 'restock':
        impact = `Stok awal produk dikurangi kembali ${qty} pcs seperti sebelum restock.`;
        break;
      case 'product_create':
        impact = 'Produk yang ditambahkan pada aktivitas ini akan dihapus sementara dari daftar.';
        break;
      case 'product_update':
        impact = 'Data produk dikembalikan ke kondisi sebelum diubah.';
        break;
      case 'product_delete':
        impact = 'Produk yang dihapus akan dimunculkan kembali.';
        break;
      case 'cashflow_create':
        impact = 'Nominal catatan transaksi ini dibatalkan dari saldo kas.';
        break;
      case 'cashflow_update':
        impact = 'Catatan transaksi kas dikembalikan ke nominal sebelumnya.';
        break;
      case 'cashflow_delete':
        impact = 'Catatan transaksi kas yang terhapus dikembalikan semula.';
        break;
      case 'store_rename':
        impact = `Nama usaha dikembalikan menjadi "${act.before_data?.name || ''}".`;
        break;
      default:
        break;
    }
    return `${impact} Baris riwayat tidak hilang, melainkan dicoret dengan status "${statusLabel}" dan tetap bisa dipulihkan kembali.`;
  }

  function findProductAcrossState(pid, preferredMonthId = null) {
    if (!pid || !state?.months) return null;
    if (preferredMonthId) {
      const mk = getMonthKeyById(preferredMonthId);
      const found = state.months[mk]?.products?.find((item) => item.id === pid);
      if (found) return found;
    }
    const activeFound = getActiveMonthData()?.products?.find((item) => item.id === pid);
    if (activeFound) return activeFound;
    for (const m of Object.values(state.months)) {
      const found = (m.products || []).find((item) => item.id === pid);
      if (found) return found;
    }
    return null;
  }

  function isActivityTargetMissing(act) {
    if (!act) return false;
    const b = act.before_data || {};
    const a = act.after_data || {};
    if (act.action_type === 'sale_add' || act.action_type === 'sale_sub' || act.action_type === 'restock' || act.action_type === 'product_update') {
      const pid = act.target_id || b.productId || a.productId || b.id || a.id;
      return !pid || !findProductAcrossState(pid, act.month_id);
    }
    if (act.action_type === 'product_create' && !isActivityCancelled(act)) {
      const pid = act.target_id || a.id;
      return Boolean(pid && !findProductAcrossState(pid, act.month_id));
    }
    return false;
  }

  async function requestCancelActivity(actId) {
    let act = (state?.activities || []).find((a) => a.id === actId);
    if (!act) return;
    if (String(act.id).startsWith('tmp_') && act._syncPromise) {
      await act._syncPromise;
    }
    if (String(act.id).startsWith('tmp_')) {
      showToast('Aktivitas sedang disimpan ke server. Tunggu sebentar lalu coba lagi.');
      return;
    }
    if (!canCancelActivity(act)) {
      showToast('Anda hanya dapat membatalkan aktivitas milik Anda sendiri.');
      return;
    }

    const resolvedId = act.id;
    const targetMissing = isActivityTargetMissing(act);
    const statusLabel = isOwnerRole() ? 'Dibatalkan oleh Pemilik' : 'Dibatalkan oleh Staf';
    const bodyDesc = targetMissing
      ? `Produk terkait aktivitas ini sudah tidak ditemukan di daftar produk. Anda tetap dapat melakukan Paksa Batalkan (Coret) agar baris ini dicoret dengan status "${statusLabel}" dan tidak dihitung pada rekap harian.`
      : describeActivityCancel(act);

    pendingStepConfirm = null;
    pendingCustomConfirm = () => executeToggleCancelActivity(resolvedId, true, targetMissing);
    $('#confirmStepTitle').textContent = targetMissing ? 'Paksa Batalkan Aktivitas?' : 'Batalkan Aktivitas?';
    $('#confirmStepBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(act.title)}</div>
      <p class="muted-text" style="margin:0;line-height:1.5">${escHtml(bodyDesc)}</p>
    `;
    const okBtn = $('#btnConfirmStepOk');
    okBtn.textContent = targetMissing ? 'Paksa Batalkan (Coret)' : 'Ya, Batalkan (Coret)';
    okBtn.className = 'btn-danger-solid';
    openModal('confirmStepModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  function requestRestoreActivity(actId) {
    const act = (state?.activities || []).find((a) => a.id === actId);
    if (!act) return;
    if (String(act.id).startsWith('tmp_')) return;
    if (!canRestoreActivity(act)) {
      showToast('Aktivitas ini hanya dapat dipulihkan oleh Pemilik usaha.');
      return;
    }

    pendingStepConfirm = null;
    pendingCustomConfirm = () => executeToggleCancelActivity(actId, false);
    $('#confirmStepTitle').textContent = 'Pulihkan Aktivitas?';
    $('#confirmStepBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(act.title)}</div>
      <p class="muted-text" style="margin:0;line-height:1.5">Status batal/coret akan dihapus dan angka stok maupun transaksi akan dikembalikan seperti saat aktivitas ini berlaku.</p>
    `;
    const okBtn = $('#btnConfirmStepOk');
    okBtn.textContent = 'Ya, Kembalikan';
    okBtn.className = 'btn-primary';
    openModal('confirmStepModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  async function applyClientActivityDataEffect(act, revert, opts = {}) {
    const force = Boolean(opts && opts.force);
    const monthKey = getMonthKeyById(act.month_id) || state.activeMonth;
    const md = state.months[monthKey] || getActiveMonthData();
    const b = act.before_data || {};
    const a = act.after_data || {};
    const nowIso = new Date().toISOString();

    if (act.action_type === 'sale_add' || act.action_type === 'sale_sub') {
      const pid = act.target_id || b.productId || a.productId;
      const p = md?.products?.find((item) => item.id === pid) || findProductAcrossState(pid, act.month_id);
      if (!p) {
        if (revert && force) return;
        throw new Error(revert
          ? 'Produk terkait sudah tidak ditemukan.'
          : 'Produk terkait sudah tidak ditemukan. Pulihkan produknya terlebih dahulu.');
      }
      const dq = Number(act.qty_delta) || 0;
      const curLocked = getProductLockedTotals(p);
      const dOmzet = Math.round(Number(
        a.deltaOmzet ?? (act.amount_delta !== undefined && act.amount_delta !== null && act.amount_delta !== 0
          ? act.amount_delta
          : dq * Number(a.snapUnitJual ?? a.jual ?? b.jual ?? p.jual ?? 0))
      ) || 0);
      const dModal = Math.round(Number(
        a.deltaModal ?? (dq * Number(a.snapUnitStor ?? a.stor ?? b.stor ?? p.stor ?? 0))
      ) || 0);

      let nextLaku;
      let nextOmzet;
      let nextModal;
      if (revert) {
        if (!force && (p.laku - dq) > p.stokAwal) {
          throw new Error('Stok awal produk tidak mencukupi untuk membatalkan pengurangan ini.');
        }
        nextLaku = Math.max(0, Math.min(p.stokAwal, p.laku - dq));
        nextOmzet = nextLaku === 0 ? 0 : Math.max(0, curLocked.totalOmzet - dOmzet);
        nextModal = nextLaku === 0 ? 0 : Math.max(0, curLocked.totalStor - dModal);
      } else {
        if (p.laku + dq > p.stokAwal) {
          throw new Error(`Sisa stok produk tidak mencukupi (sisa ${Math.max(0, p.stokAwal - p.laku)} pcs).`);
        }
        nextLaku = Math.max(0, p.laku + dq);
        nextOmzet = nextLaku === 0 ? 0 : Math.max(0, curLocked.totalOmzet + dOmzet);
        nextModal = nextLaku === 0 ? 0 : Math.max(0, curLocked.totalStor + dModal);
      }

      const { error } = await sb
        .from('products')
        .update({
          barang_laku: nextLaku,
          omzet_terkunci: nextOmzet,
          modal_terkunci: nextModal,
          last_accessed_at: nowIso,
          updated_at: nowIso
        })
        .eq('id', p.id)
        .eq('tenant_id', activeTenant.id);
      if (error) throw error;
      p.laku = nextLaku;
      p.omzetTerkunci = nextOmzet;
      p.modalTerkunci = nextModal;
      p.lastAccessedAt = nowIso;
    } else if (act.action_type === 'restock') {
      const pid = act.target_id || b.productId || a.productId;
      const p = md?.products?.find((item) => item.id === pid) || findProductAcrossState(pid, act.month_id);
      if (!p) {
        if (revert && force) return;
        throw new Error(revert
          ? 'Produk terkait sudah tidak ditemukan.'
          : 'Produk terkait sudah tidak ditemukan. Pulihkan produknya terlebih dahulu.');
      }
      const qty = Math.abs(Number(act.qty_delta) || 0);
      if (revert && !force && (p.stokAwal - qty) < p.laku) {
        throw new Error('Restock tidak dapat dibatalkan karena stok tersebut sudah terjual.');
      }
      const nextAwal = revert ? Math.max(p.laku, p.stokAwal - qty) : (p.stokAwal + qty);
      const { error } = await sb
        .from('products')
        .update({ stok_awal: nextAwal, last_accessed_at: nowIso, updated_at: nowIso })
        .eq('id', p.id)
        .eq('tenant_id', activeTenant.id);
      if (error) throw error;
      p.stokAwal = nextAwal;
      p.lastAccessedAt = nowIso;
    } else if (act.action_type === 'product_create') {
      const pid = act.target_id || a.id;
      if (revert) {
        if (pid) {
          const { error } = await sb.from('products').delete().eq('id', pid).eq('tenant_id', activeTenant.id);
          if (error) throw error;
          if (md) md.products = md.products.filter((item) => item.id !== pid);
        }
      } else if (md && a.name) {
        const lakuVal = Math.max(0, Number(a.laku) || 0);
        const storVal = Number(a.stor) || 0;
        const jualVal = Number(a.jual) || 0;
        const omzVal = lakuVal === 0 ? 0 : Math.max(0, Math.round(Number(a.omzetTerkunci ?? (lakuVal * jualVal)) || 0));
        const modVal = lakuVal === 0 ? 0 : Math.max(0, Math.round(Number(a.modalTerkunci ?? (lakuVal * storVal)) || 0));
        const payload = {
          tenant_id: activeTenant.id,
          month_id: act.month_id || md.id,
          name: a.name,
          category: a.category || 'Umum',
          harga_stor: storVal,
          harga_jual: jualVal,
          stok_awal: Math.max(0, Number(a.stokAwal) || 0),
          barang_laku: lakuVal,
          omzet_terkunci: omzVal,
          modal_terkunci: modVal,
          sort_order: Number(a.sortOrder) || 0
        };
        if (pid && /^[0-9a-f-]{36}$/i.test(String(pid))) payload.id = pid;
        const { data: restored, error } = await sb.from('products').upsert(payload, { onConflict: 'id' }).select().single();
        if (error) throw error;
        if (restored) {
          act.target_id = restored.id;
          if (act.after_data && typeof act.after_data === 'object') act.after_data.id = restored.id;
          const existingIdx = md.products.findIndex((item) => item.id === restored.id);
          const mappedProd = {
            id: restored.id,
            name: restored.name,
            category: restored.category || 'Umum',
            stor: restored.harga_stor,
            jual: restored.harga_jual,
            stokAwal: restored.stok_awal,
            laku: restored.barang_laku,
            omzetTerkunci: restored.omzet_terkunci ?? omzVal,
            modalTerkunci: restored.modal_terkunci ?? modVal,
            sortOrder: restored.sort_order || 0,
            lastAccessedAt: nowIso
          };
          if (existingIdx >= 0) md.products[existingIdx] = mappedProd;
          else md.products.push(mappedProd);
          md.products.sort((x, y) => (x.sortOrder || 0) - (y.sortOrder || 0));
        }
      }
    } else if (act.action_type === 'product_update') {
      const snap = revert ? b : a;
      const pid = act.target_id || snap.id || b.id || a.id;
      const p = md?.products?.find((item) => item.id === pid);
      if (pid && snap && snap.name) {
        const sLaku = Math.max(0, Number(snap.laku) || 0);
        const sStor = Number(snap.stor) || 0;
        const sJual = Number(snap.jual) || 0;
        const sOmzet = sLaku === 0 ? 0 : Math.max(0, Math.round(Number(snap.omzetTerkunci ?? (sLaku * sJual)) || 0));
        const sModal = sLaku === 0 ? 0 : Math.max(0, Math.round(Number(snap.modalTerkunci ?? (sLaku * sStor)) || 0));
        const { error } = await sb
          .from('products')
          .update({
            name: snap.name,
            category: snap.category || 'Umum',
            harga_stor: sStor,
            harga_jual: sJual,
            stok_awal: Math.max(0, Number(snap.stokAwal) || 0),
            barang_laku: sLaku,
            omzet_terkunci: sOmzet,
            modal_terkunci: sModal,
            last_accessed_at: nowIso,
            updated_at: nowIso
          })
          .eq('id', pid)
          .eq('tenant_id', activeTenant.id);
        if (error) throw error;
        if (p) {
          Object.assign(p, {
            name: snap.name,
            category: snap.category || 'Umum',
            stor: sStor,
            jual: sJual,
            stokAwal: Math.max(0, Number(snap.stokAwal) || 0),
            laku: sLaku,
            omzetTerkunci: sOmzet,
            modalTerkunci: sModal,
            lastAccessedAt: nowIso
          });
        }
      }
    } else if (act.action_type === 'product_delete') {
      const pid = act.target_id || b.id;
      if (revert) {
        const targetMonthId = b.monthId || act.month_id || md?.id;
        const alreadyExists = md?.products?.some((item) => item.id === pid);
        if (!alreadyExists && targetMonthId && b.name) {
          const bLaku = Math.max(0, Number(b.laku) || 0);
          const bStor = Number(b.stor) || 0;
          const bJual = Number(b.jual) || 0;
          const bOmzet = bLaku === 0 ? 0 : Math.max(0, Math.round(Number(b.omzetTerkunci ?? (bLaku * bJual)) || 0));
          const bModal = bLaku === 0 ? 0 : Math.max(0, Math.round(Number(b.modalTerkunci ?? (bLaku * bStor)) || 0));
          const insertPayload = {
            tenant_id: activeTenant.id,
            month_id: targetMonthId,
            name: b.name,
            category: b.category || 'Umum',
            harga_stor: bStor,
            harga_jual: bJual,
            stok_awal: Math.max(0, Number(b.stokAwal) || 0),
            barang_laku: bLaku,
            omzet_terkunci: bOmzet,
            modal_terkunci: bModal,
            sort_order: Number(b.sortOrder) || 0
          };
          if (pid && /^[0-9a-f-]{36}$/i.test(String(pid))) insertPayload.id = pid;
          const { data: restored, error } = await sb.from('products').upsert(insertPayload, { onConflict: 'id' }).select().single();
          if (error) throw error;
          if (md && restored) {
            md.products.push({
              id: restored.id,
              name: restored.name,
              category: restored.category || 'Umum',
              stor: restored.harga_stor,
              jual: restored.harga_jual,
              stokAwal: restored.stok_awal,
              laku: restored.barang_laku,
              omzetTerkunci: restored.omzet_terkunci ?? bOmzet,
              modalTerkunci: restored.modal_terkunci ?? bModal,
              sortOrder: restored.sort_order || 0,
              lastAccessedAt: nowIso
            });
            md.products.sort((x, y) => (x.sortOrder || 0) - (y.sortOrder || 0));
          }
        }
      } else if (pid) {
        const { error } = await sb.from('products').delete().eq('id', pid).eq('tenant_id', activeTenant.id);
        if (error) throw error;
        if (md) md.products = md.products.filter((item) => item.id !== pid);
      }
    } else if (act.action_type === 'cashflow_create') {
      const cid = act.target_id || a.id;
      if (revert) {
        if (cid) {
          const { error } = await sb.from('cashflows').delete().eq('id', cid).eq('tenant_id', activeTenant.id);
          if (error) throw error;
          if (md) md.cashflows = (md.cashflows || []).filter((t) => t.id !== cid);
        }
      } else if (md) {
        const payload = {
          tenant_id: activeTenant.id,
          month_id: act.month_id || md.id,
          type: a.type === 'in' ? 'in' : 'out',
          amount: Math.max(1, Number(a.amount || Math.abs(act.amount_delta) || 1)),
          description: a.desc || act.title,
          tx_date: a.date || act.tx_date || todayISO()
        };
        if (cid && /^[0-9a-f-]{36}$/i.test(String(cid))) payload.id = cid;
        const { data: restored, error } = await sb.from('cashflows').upsert(payload, { onConflict: 'id' }).select().single();
        if (error) throw error;
        if (restored) {
          act.target_id = restored.id;
          if (act.after_data && typeof act.after_data === 'object') act.after_data.id = restored.id;
          if (!md.cashflows) md.cashflows = [];
          const exIdx = md.cashflows.findIndex((t) => t.id === restored.id);
          const mappedCf = {
            id: restored.id,
            type: restored.type,
            amount: restored.amount,
            desc: restored.description,
            date: restored.tx_date
          };
          if (exIdx >= 0) md.cashflows[exIdx] = mappedCf;
          else md.cashflows.push(mappedCf);
        }
      }
    } else if (act.action_type === 'cashflow_update') {
      const snap = revert ? b : a;
      const cid = act.target_id || snap.id || b.id || a.id;
      if (cid && snap && snap.desc) {
        const { error } = await sb
          .from('cashflows')
          .update({
            type: snap.type || 'out',
            amount: Math.max(1, Number(snap.amount) || 1),
            description: snap.desc,
            tx_date: snap.date || todayISO()
          })
          .eq('id', cid)
          .eq('tenant_id', activeTenant.id);
        if (error) throw error;
        const ex = md?.cashflows?.find((t) => t.id === cid);
        if (ex) Object.assign(ex, { type: snap.type, amount: snap.amount, desc: snap.desc, date: snap.date });
      }
    } else if (act.action_type === 'cashflow_delete') {
      const cid = act.target_id || b.id;
      if (revert) {
        const targetMonthId = b.monthId || act.month_id || md?.id;
        const alreadyExists = md?.cashflows?.some((t) => t.id === cid);
        if (!alreadyExists && targetMonthId && b.desc) {
          const insertPayload = {
            tenant_id: activeTenant.id,
            month_id: targetMonthId,
            type: b.type || 'out',
            amount: Math.max(1, Number(b.amount) || 1),
            description: b.desc,
            tx_date: b.date || act.tx_date || todayISO()
          };
          if (cid && /^[0-9a-f-]{36}$/i.test(String(cid))) insertPayload.id = cid;
          const { data: restored, error } = await sb.from('cashflows').upsert(insertPayload, { onConflict: 'id' }).select().single();
          if (error) throw error;
          if (md && restored) {
            if (!md.cashflows) md.cashflows = [];
            md.cashflows.push({
              id: restored.id,
              type: restored.type,
              amount: restored.amount,
              desc: restored.description,
              date: restored.tx_date
            });
          }
        }
      } else if (cid) {
        const { error } = await sb.from('cashflows').delete().eq('id', cid).eq('tenant_id', activeTenant.id);
        if (error) throw error;
        if (md) md.cashflows = (md.cashflows || []).filter((t) => t.id !== cid);
      }
    } else if (act.action_type === 'store_rename') {
      const snap = revert ? b : a;
      const targetName = String(snap?.name || '').trim();
      if (targetName) {
        const { error } = await sb
          .from('tenants')
          .update({ name: targetName, updated_at: nowIso })
          .eq('id', activeTenant.id);
        if (error) throw error;
        activeTenant.name = targetName;
        state.storeName = targetName;
        const m = userMemberships.find((x) => x.tenant && x.tenant.id === activeTenant.id);
        if (m) m.tenant.name = targetName;
      }
    }
  }

  async function executeToggleCancelActivity(actId, shouldCancel, force = false) {
    const act = (state?.activities || []).find((a) => a.id === actId);
    if (!act || !sb || !activeTenant) return;

    flushPendingSoldUpdates();
    setSyncBadge('syncing', shouldCancel ? 'Membatalkan...' : 'Memulihkan...');

    try {
      const rpcParams = force
        ? { p_activity_id: actId, p_cancel: Boolean(shouldCancel), p_force: true }
        : { p_activity_id: actId, p_cancel: Boolean(shouldCancel) };
      const { data: rpcRow, error: rpcErr } = await sb.rpc('toggle_cancel_activity', rpcParams);

      if (!rpcErr && rpcRow) {
        Object.assign(act, rpcRow);
        writeLocalActivityCancelState(activeTenant.id, actId, {
          is_cancelled: Boolean(rpcRow.is_cancelled),
          cancelled_at: rpcRow.cancelled_at || null,
          cancelled_by_id: rpcRow.cancelled_by_id || null,
          cancelled_by_role: rpcRow.cancelled_by_role || null,
          cancelled_by_name: rpcRow.cancelled_by_name || '',
          cancelled_by_email: rpcRow.cancelled_by_email || '',
          restoredTargetId: rpcRow.target_id || act.target_id || null,
          state_updated_at: rpcRow.cancelled_at || new Date().toISOString()
        });
        saveWorkspaceCache();
        lastSharedSyncAt = 0;
        await refreshSharedStoreData(true);
        renderAll(true);
        showToast(shouldCancel ? 'Aktivitas dibatalkan (dicoret).' : 'Aktivitas dikembalikan seperti semula.');
        return;
      }

      if (rpcErr && !/toggle_cancel_activity|PGRST202/i.test(rpcErr.message || rpcErr.code || '')) {
        throw rpcErr;
      }

      // Client + Cloud Event-Sourced Persistence if SQL RPC has not been applied yet
      await applyClientActivityDataEffect(act, Boolean(shouldCancel), { force: Boolean(force) });
      const actor = getActorMeta();
      const roleVal = isOwnerRole() ? 'owner' : 'staff';
      const nowIso = new Date().toISOString();
      const cancelMeta = shouldCancel
        ? {
            is_cancelled: true,
            cancelled_at: nowIso,
            cancelled_by_id: actor.id,
            cancelled_by_role: roleVal,
            cancelled_by_name: actor.name,
            cancelled_by_email: actor.email,
            restoredTargetId: act.target_id || null,
            state_updated_at: nowIso
          }
        : {
            is_cancelled: false,
            cancelled_at: null,
            cancelled_by_id: null,
            cancelled_by_role: null,
            cancelled_by_name: '',
            cancelled_by_email: '',
            restoredTargetId: act.target_id || null,
            state_updated_at: nowIso
          };

      Object.assign(act, cancelMeta);
      writeLocalActivityCancelState(activeTenant.id, actId, cancelMeta);
      saveWorkspaceCache();
      lastSharedSyncAt = Date.now();
      renderAll(true);

      // Persist cancel/restore state into public.activity_logs so it survives refresh, tab switch & multi-device sync
      const { data: markerRow, error: markerErr } = await sb
        .from('activity_logs')
        .insert({
          tenant_id: activeTenant.id,
          month_id: act.month_id || null,
          action_type: 'stor_paid_toggle',
          category: 'lainnya',
          target_id: actId,
          title: '__ACT_CANCEL_STATE__',
          detail: shouldCancel ? 'cancelled' : 'restored',
          amount_delta: 0,
          qty_delta: 0,
          before_data: null,
          after_data: {
            __sysCancelState: true,
            targetActivityId: actId,
            ...cancelMeta
          },
          actor_id: actor.id,
          actor_email: actor.email,
          actor_name: actor.name,
          actor_role: roleVal,
          tx_date: todayISO()
        })
        .select('id')
        .single();

      // Keep DB clean by removing older state markers for this same activity when called by Owner
      if (!markerErr && markerRow?.id && isOwnerRole()) {
        sb.from('activity_logs')
          .delete()
          .eq('tenant_id', activeTenant.id)
          .eq('target_id', actId)
          .eq('title', '__ACT_CANCEL_STATE__')
          .neq('id', markerRow.id)
          .then(() => {});
      }

      setSyncBadge('', 'Tersinkronisasi ke cloud');
      showToast(shouldCancel ? 'Aktivitas dibatalkan (dicoret).' : 'Aktivitas dikembalikan seperti semula.');
    } catch (err) {
      setSyncBadge('error', 'Gagal memproses');
      const errMsg = err?.message || 'Coba lagi.';
      if (shouldCancel && !force && /tidak ditemukan|sudah terjual|tidak mencukupi/i.test(errMsg)) {
        pendingStepConfirm = null;
        pendingCustomConfirm = () => executeToggleCancelActivity(actId, true, true);
        $('#confirmStepTitle').textContent = 'Paksa Batalkan Aktivitas?';
        $('#confirmStepBody').innerHTML = `
          <div class="confirm-prod-name">${escHtml(act.title)}</div>
          <p class="muted-text" style="margin:0;line-height:1.5">${escHtml(errMsg)} Tetap lanjutkan <strong>Paksa Batalkan (Coret)</strong> pada riwayat ini?</p>
        `;
        const okBtn = $('#btnConfirmStepOk');
        okBtn.textContent = 'Paksa Batalkan (Coret)';
        okBtn.className = 'btn-danger-solid';
        openModal('confirmStepModal');
        setTimeout(() => okBtn.focus(), 30);
        return;
      }
      showToast((shouldCancel ? 'Gagal membatalkan: ' : 'Gagal memulihkan: ') + errMsg);
    }
  }

  async function openOwnerDeleteActivityModal(actId) {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik usaha yang dapat menghapus permanen riwayat aktivitas.');
      return;
    }
    const act = (state?.activities || []).find((a) => a.id === actId);
    if (!act) return;
    if (String(act.id).startsWith('tmp_') && act._syncPromise) {
      await act._syncPromise;
    }
    if (String(act.id).startsWith('tmp_')) {
      showToast('Aktivitas sedang disimpan ke server. Tunggu sebentar lalu coba lagi.');
      return;
    }

    const targetMissing = isActivityTargetMissing(act);
    const okBtn = $('#btnDelActConfirmOk');
    $('#delActIdInput').value = act.id;
    $('#delActAckCheck').checked = false;
    $('#delActConfirmInput').value = '';
    if (okBtn) {
      okBtn.disabled = true;
      okBtn.dataset.forceMode = targetMissing ? '1' : '0';
      okBtn.textContent = targetMissing ? 'Paksa Hapus Permanen' : 'Hapus Permanen';
    }

    let statusNote = 'Efek angka aktivitas ini akan dikembalikan ke kondisi semula terlebih dahulu, lalu baris riwayat dihapus permanen.';
    if (isActivityCancelled(act)) {
      statusNote = 'Efek angka aktivitas ini sudah dibatalkan sebelumnya. Baris riwayat akan dihapus permanen dari database.';
    } else if (targetMissing) {
      statusNote = 'Produk atau data terkait sudah tidak ditemukan di daftar saat ini. Konfirmasi di bawah akan langsung menjalankan Paksa Hapus Permanen pada baris riwayat ini.';
    }

    $('#delActWarningBox').innerHTML = `
      Anda akan <strong>${targetMissing ? 'memaksa hapus permanen' : 'menghapus permanen'}</strong> riwayat salah input berikut:<br/>
      <strong style="display:block;margin-top:5px">${escHtml(act.title)}</strong>
      ${act.detail ? `<span style="display:block;font-size:0.78rem;opacity:0.86">${escHtml(act.detail)}</span>` : ''}
      <span style="display:block;margin-top:7px;font-size:0.8rem">${escHtml(statusNote)}</span>
    `;

    openModal('deleteActivityModal');
    setTimeout(() => $('#delActConfirmInput').focus(), 40);
  }

  function evaluateDeleteActivityReady() {
    const ack = Boolean($('#delActAckCheck')?.checked);
    const typed = ($('#delActConfirmInput')?.value || '').trim().toUpperCase();
    const okBtn = $('#btnDelActConfirmOk');
    if (okBtn) {
      okBtn.disabled = !(ack && typed === 'HAPUS');
    }
  }

  async function executeOwnerPermanentDeleteActivity(e) {
    e.preventDefault();
    if (!isOwnerRole() || !sb || !activeTenant) return;
    const actId = ($('#delActIdInput')?.value || '').trim();
    const ack = Boolean($('#delActAckCheck')?.checked);
    const typed = ($('#delActConfirmInput')?.value || '').trim().toUpperCase();
    if (!actId || !ack || typed !== 'HAPUS') return;

    const act = (state?.activities || []).find((a) => a.id === actId);
    if (!act) return;

    const okBtn = $('#btnDelActConfirmOk');
    okBtn.disabled = true;
    okBtn.textContent = 'Menghapus...';
    flushPendingSoldUpdates();

    try {
      const { error: rpcErr } = await sb.rpc('owner_permanent_delete_activity', {
        p_activity_id: actId,
        p_confirm_word: 'HAPUS'
      });

      if (!rpcErr) {
        writeLocalActivityCancelState(activeTenant.id, actId, null);
        state.activities = (state.activities || []).filter((item) => item.id !== actId);
        saveWorkspaceCache();
        closeModal('deleteActivityModal');
        okBtn.textContent = 'Hapus Permanen';
        lastSharedSyncAt = 0;
        await refreshSharedStoreData(true);
        renderAll(true);
        showToast('Riwayat salah input berhasil dihapus permanen.');
        return;
      }

      if (rpcErr && !/owner_permanent_delete_activity|PGRST202/i.test(rpcErr.message || rpcErr.code || '')) {
        throw rpcErr;
      }

      // Client fallback if SQL RPC has not been applied yet (Force Delete safe: never block deletion if target product/data is already missing)
      if (!isActivityCancelled(act) && act.action_type !== 'product_delete' && act.action_type !== 'cashflow_delete') {
        try {
          await applyClientActivityDataEffect(act, true, { force: true });
        } catch (effectErr) {
          console.warn('Force delete skipped target revert:', effectErr?.message || effectErr);
        }
      }
      const { error: delErr } = await sb
        .from('activity_logs')
        .delete()
        .eq('id', actId)
        .eq('tenant_id', activeTenant.id);
      if (delErr) throw delErr;
      await sb
        .from('activity_logs')
        .delete()
        .eq('tenant_id', activeTenant.id)
        .eq('target_id', actId)
        .eq('title', '__ACT_CANCEL_STATE__');
      writeLocalActivityCancelState(activeTenant.id, actId, null);

      state.activities = (state.activities || []).filter((item) => item.id !== actId);
      saveWorkspaceCache();
      closeModal('deleteActivityModal');
      okBtn.textContent = 'Hapus Permanen';
      renderAll(true);
      showToast('Riwayat salah input berhasil dihapus permanen.');
    } catch (err) {
      okBtn.disabled = false;
      okBtn.textContent = okBtn.dataset.forceMode === '1' ? 'Paksa Hapus Permanen' : 'Hapus Permanen';
      showToast('Gagal menghapus permanen: ' + (err?.message || 'Coba lagi.'));
    }
  }

  // ================= RENDERING =================
  function renderStoreSwitcher() {
    const owned = getOwnedMemberships();
    const staff = getStaffMemberships();
    const rolePill = $('#dashboardRolePill');
    if (rolePill) {
      rolePill.classList.toggle('hidden', activeRole !== 'staff');
    }

    const pop = $('#storeDropdownPopover');
    if (!pop) return;

    const checkSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
    const lockSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;

    const renderGroup = (title, items) => {
      if (!items.length) return '';
      return `
        <div class="store-pop-group-label">${title}</div>
        ${items.map((m) => {
          const isCur = activeTenant && m.tenant.id === activeTenant.id;
          const suspended = isTenantLockedObj(m.tenant);
          const proLocked = isMembershipProLocked(m);
          const effPro = isTenantEffectivelyPro(m.tenant);
          const subTag = suspended
            ? 'Akses nonaktif'
            : (proLocked
              ? 'Terkunci (Khusus Pro)'
              : (m.role === 'owner'
                ? (effPro ? 'Pemilik | Pro' : 'Pemilik | Free')
                : 'Pengelola'));
          return `
            <button type="button" class="store-pop-item ${isCur ? 'active' : ''}" role="menuitem" data-switch-store="${m.tenant.id}" ${proLocked ? 'style="opacity:0.65"' : ''}>
              <span class="store-pop-item-main">
                <span class="store-pop-name">${escHtml(m.tenant.name)}</span>
                <span class="store-pop-sub">${subTag}</span>
              </span>
              ${isCur ? checkSvg : (suspended ? `<span class="sa-badge expired">Nonaktif</span>` : (proLocked ? `<span class="sa-badge pro">Pro</span>` : ''))}
            </button>
          `;
        }).join('')}
      `;
    };

    const isFirstPersonal = owned.length === 0;
    const isAtMaxStores = owned.length >= PLAN_LIMITS.pro.maxStores;
    const needsPro = !isFirstPersonal && !hasActiveProOwnedStore();
    const actionLabel = isFirstPersonal
      ? '+ Buka Usaha Pribadi'
      : (isAtMaxStores ? `Usaha Pribadi (${owned.length}/${PLAN_LIMITS.pro.maxStores})` : '+ Buka Usaha Baru');

    const gearSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;

    pop.innerHTML = `
      ${renderGroup('Usaha Pribadi', owned)}
      ${renderGroup('Usaha Owner', staff)}
      <div class="store-pop-divider"></div>
      <button type="button" class="store-pop-action" role="menuitem" data-create-store="1" ${isAtMaxStores ? 'disabled style="opacity:0.55;cursor:not-allowed"' : ''}>
        <span class="store-pop-action-left">
          ${needsPro ? `<span class="store-lock-icon">${lockSvg}</span>` : ''}
          <span>${actionLabel}</span>
        </span>
        ${needsPro ? '<span class="sa-badge pro">Pro</span>' : (isFirstPersonal ? '<span class="sa-badge active">Gratis</span>' : `<span class="sa-badge free">${owned.length}/${PLAN_LIMITS.pro.maxStores}</span>`)}
      </button>
      <button type="button" class="store-pop-action" role="menuitem" data-open-settings="1">
        <span class="store-pop-action-left">
          ${gearSvg}
          <span>Pengaturan</span>
        </span>
      </button>
    `;
  }

  function renderAccountStoreSwitcher() {
    const owned = getOwnedMemberships();
    const badge = $('#accStoreCountBadge');
    if (badge) badge.textContent = `${userMemberships.length} usaha`;

    const listEl = $('#accountStoreList');
    if (listEl) {
      if (userMemberships.length <= 1) {
        listEl.innerHTML = '';
        listEl.classList.add('hidden');
      } else {
        listEl.classList.remove('hidden');
        const canDelOwned = owned.length > 1;
        listEl.innerHTML = userMemberships.map((m) => {
          const isCur = activeTenant && m.tenant.id === activeTenant.id;
          const suspended = isTenantLockedObj(m.tenant);
          const proLocked = isMembershipProLocked(m);
          const showTrash = canDelOwned && m.role === 'owner';
          return `
            <div class="store-acc-item-wrap">
              <button type="button" class="store-acc-row ${isCur ? 'active' : ''}" data-switch-store="${m.tenant.id}" ${proLocked ? 'style="opacity:0.65"' : ''}>
                <div style="min-width:0">
                  <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(m.tenant.name)}</strong>
                  <div class="muted-text" style="font-size:0.74rem">${m.role === 'owner' ? 'Usaha Pribadi' : 'Usaha Owner (Pengelola)'}${suspended ? ' | Nonaktif' : (proLocked ? ' | Terkunci (Pro)' : '')}</div>
                </div>
                <span class="sa-badge ${isCur ? 'pro' : ((suspended || proLocked) ? 'expired' : 'free')}">${isCur ? 'Aktif' : ((suspended || proLocked) ? 'Terkunci' : 'Pilih')}</span>
              </button>
              ${showTrash ? `<button type="button" class="mini-icon-btn danger" data-owner-del-store="${m.tenant.id}" title="Hapus usaha ${escHtml(m.tenant.name)}" aria-label="Hapus usaha ${escHtml(m.tenant.name)}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg></button>` : ''}
            </div>
          `;
        }).join('');
      }
    }

    const isFirstPersonal = owned.length === 0;
    const isAtMaxStores = owned.length >= PLAN_LIMITS.pro.maxStores;
    const needsPro = !isFirstPersonal && !hasActiveProOwnedStore();
    const createBtn = $('#btnOpenCreateStoreFromAcc');
    const lockEl = $('#accCreateStoreLock');
    const lblEl = $('#accCreateStoreLabel');
    if (createBtn) createBtn.disabled = isAtMaxStores;
    if (lockEl) lockEl.classList.toggle('hidden', !needsPro);
    if (lblEl) {
      lblEl.textContent = isFirstPersonal
        ? '+ Buka Usaha Pribadi'
        : (isAtMaxStores
          ? `Maks. ${PLAN_LIMITS.pro.maxStores} Usaha Pribadi Tercapai`
          : (needsPro ? '+ Buka Usaha Baru (Pro)' : `+ Buka Usaha Baru (${owned.length}/${PLAN_LIMITS.pro.maxStores})`));
    }
  }

  function renderBrandAndAccount() {
    const store = state?.storeName || 'Stokar';
    $('#sidebarStoreName').textContent = store;
    $('#dashboardStoreTitle').textContent = store;
    renderStoreSwitcher();
  }

  function renderMonthSelector() {
    const sel = $('#monthSelect');
    const keys = Object.keys(state.months).sort().reverse();
    sel.innerHTML = keys
      .map((k) => `<option value="${k}" ${k === state.activeMonth ? 'selected' : ''}>${formatMonthLabel(k)}</option>`)
      .join('');
  }

  function renderDashboardCategoryBar(md) {
    const bar = $('#dashboardCategoryBar');
    if (!bar) return;
    const cats = getOrderedCategories(md);
    if (dashboardCategory !== 'all' && !cats.includes(dashboardCategory)) {
      dashboardCategory = 'all';
    }
    if ((md.products || []).length === 0) {
      bar.innerHTML = '';
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = [
      `<button type="button" class="cat-pill ${dashboardCategory === 'all' ? 'active' : ''}" data-dash-cat="all">Semua (${md.products.length})</button>`,
      ...cats.map((c) => `<button type="button" class="cat-pill ${dashboardCategory === c ? 'active' : ''}" data-dash-cat="${escHtml(c)}" data-drag-cat="${escHtml(c)}" title="Tahan lama lalu geser untuk memindahkan posisi kategori">${escHtml(c)}</button>`)
    ].join('');
  }

  function renderDashboard() {
    const md = getActiveMonthData();
    if (!md) return;
    const stats = computeMonthStats(md);

    // 1. KPI Cards (Fixed font size: full detailed Rp first, fallback to Jt / M only if card width overflows)
    setSmartRp($('#kpiOmzet'), stats.omzet);

    setSmartPcs($('#kpiSisaStok'), stats.totalSisaStok);
    $('#kpiProdukCount').textContent = `${stats.productCount} jenis produk`;

    setSmartRp($('#kpiProfit'), stats.labaBersih);
    $('#kpiProfitSub').textContent = 'Laba Bersih';

    setSmartRp($('#kpiTotalStor'), stats.totalStor);
    $('#kpiKasSaldo').textContent = 'Modal';

    // 2. Horizontal Draggable Category List (Replaces old banners; all notifications moved to Bell icon)
    renderDashboardCategoryBar(md);

    const accessibleSet = getAccessibleProductIds(md);
    const q = ($('#dashboardSearch').value || '').trim().toLowerCase();
    let list = md.products;
    if (dashboardCategory !== 'all') {
      list = list.filter((p) => (p.category || 'Umum') === dashboardCategory);
    }
    if (q) {
      list = list.filter((p) => p.name.toLowerCase().includes(q) || (p.category || '').toLowerCase().includes(q));
    }
    if (accessibleSet) {
      const unlocked = list.filter((p) => accessibleSet.has(p.id));
      const locked = list.filter((p) => !accessibleSet.has(p.id));
      list = [...unlocked, ...locked];
    }

    const wrap = $('#quickSellList');
    if (list.length === 0) {
      wrap.innerHTML = md.products.length === 0
        ? `<div class="empty-state">Belum ada produk di bulan ini. Ketuk tombol <strong>+ Tambah Produk</strong> di atas untuk menambah produk pertama Anda.</div>`
        : `<div class="empty-state">Tidak ada produk yang cocok dengan filter saat ini.</div>`;
      return;
    }

    const lockSvg = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;

    wrap.innerHTML = list.map((p) => {
      const isLocked = Boolean(accessibleSet && !accessibleSet.has(p.id));
      const sisa = Math.max(0, p.stokAwal - p.laku);
      const pillClass = sisa === 0 ? 'empty' : sisa === 1 ? 'low' : '';
      const pillText = sisa === 0 ? 'Habis' : `Sisa ${sisa}`;
      return `
        <div class="quick-item ${isLocked ? 'is-pro-locked' : ''}" ${isLocked ? `data-locked-prod="${p.id}"` : `data-drag-prod="${p.id}"`}>
          <div class="quick-info">
            <div class="quick-name" data-full-name="${escHtml(p.name)}">${escHtml(p.name)}</div>
            <div class="quick-meta">
              <span>Jual ${formatRp(p.jual)}</span>
              ${isLocked
                ? `<span class="locked-prod-pill">${lockSvg}<span>Terkunci (Pro)</span></span>`
                : `<span class="stock-pill ${pillClass}">${pillText}</span>${sisa === 0 ? `<button type="button" class="quick-restock-btn" data-restock="${p.id}">+Restock</button>` : ''}`}
            </div>
          </div>
          <div class="stepper stepper-plus-only" aria-label="Tambah barang laku ${escHtml(p.name)}">
            <span class="step-val" title="Barang Laku">${p.laku}</span>
            <button type="button" class="step-btn plus" data-step="1" data-id="${p.id}" ${(isLocked || sisa <= 0) ? 'disabled' : ''} aria-label="Tambah laku">+</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderCategoryFilter() {
    const md = getActiveMonthData();
    const sel = $('#categoryFilter');
    const prev = sel.value;
    const cats = getOrderedCategories(md);
    sel.innerHTML = `<option value="all">Semua Kategori (${md.products.length})</option>` +
      cats.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
    if (cats.includes(prev)) sel.value = prev;
    renderProductCategorySuggestions();
  }

  function getFilteredProducts() {
    const md = getActiveMonthData();
    const q = ($('#stockSearch').value || '').trim().toLowerCase();
    const cat = $('#categoryFilter').value;
    const status = $('#statusFilter').value;
    const accessibleSet = getAccessibleProductIds(md);

    const filtered = md.products.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !(p.category || '').toLowerCase().includes(q)) return false;
      if (cat !== 'all' && (p.category || 'Umum') !== cat) return false;
      const sisa = Math.max(0, p.stokAwal - p.laku);
      if (status === 'sold' && p.laku <= 0) return false;
      if (status === 'low' && sisa > 1) return false;
      if (status === 'empty' && sisa !== 0) return false;
      return true;
    });

    if (accessibleSet) {
      return [
        ...filtered.filter((p) => accessibleSet.has(p.id)),
        ...filtered.filter((p) => !accessibleSet.has(p.id))
      ];
    }
    return filtered;
  }

  function renderStock() {
    renderCategoryFilter();
    const md = getActiveMonthData();
    const accessibleSet = getAccessibleProductIds(md);
    const items = getFilteredProducts();

    const cardsWrap = $('#stockCardsWrap');
    const tableWrap = $('#stockTableWrap');
    cardsWrap.classList.toggle('hidden', stockViewMode !== 'cards');
    tableWrap.classList.toggle('hidden', stockViewMode !== 'table');

    if (items.length === 0) {
      cardsWrap.innerHTML = `<div class="empty-state">Belum ada produk sesuai filter. Klik <strong>+ Tambah Produk</strong> untuk menambahkan.</div>`;
      $('#stockTableBody').innerHTML = `<tr><td colspan="9" class="center" style="padding:28px;color:var(--text-muted)">Tidak ada produk sesuai filter.</td></tr>`;
      $('#stockTableFoot').innerHTML = '';
      return;
    }

    const lockSvg = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;

    if (stockViewMode === 'cards') {
      cardsWrap.innerHTML = items.map((p) => {
        const isLocked = Boolean(accessibleSet && !accessibleSet.has(p.id));
        const sisa = Math.max(0, p.stokAwal - p.laku);
        const { totalStor, totalLaba: laba } = getProductLockedTotals(p);
        const pillClass = sisa === 0 ? 'empty' : sisa === 1 ? 'low' : '';
        return `
          <article class="prod-card ${isLocked ? 'is-pro-locked' : ''}" ${isLocked ? `data-locked-prod="${p.id}"` : `data-drag-prod="${p.id}"`}>
            <div class="prod-card-top">
              <div>
                <span class="prod-cat">${escHtml(p.category || 'Umum')} ${isLocked ? `<span class="locked-prod-pill">${lockSvg}<span>Terkunci (Pro)</span></span>` : `<span class="stock-pill ${pillClass}">Sisa ${sisa} / ${p.stokAwal}</span>`}</span>
                <h3 class="prod-title">${escHtml(p.name)}</h3>
              </div>
              <div class="prod-actions">
                ${isLocked ? '' : `
                  <button type="button" class="restock-mini-btn" data-restock="${p.id}" title="Restock barang masuk" aria-label="Restock ${escHtml(p.name)}">+Stok</button>
                  <button type="button" class="mini-icon-btn" data-edit="${p.id}" title="Edit produk" aria-label="Edit ${escHtml(p.name)}">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                  </button>
                `}
                ${isOwnerRole() ? `<button type="button" class="mini-icon-btn danger" data-del="${p.id}" title="Hapus produk" aria-label="Hapus ${escHtml(p.name)}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg></button>` : ''}
              </div>
            </div>

            <div class="prod-metrics">
              <div><span class="pm-label">Harga Modal</span><span class="pm-val">${formatRp(p.stor)}</span></div>
              <div><span class="pm-label">Harga Jual</span><span class="pm-val">${formatRp(p.jual)}</span></div>
              <div><span class="pm-label">Laba Terjual</span><span class="pm-val text-green">${laba > 0 ? formatRp(laba) : '-'}</span></div>
            </div>

            <div class="prod-card-bottom">
              <div class="prod-stor-total">
                <small>Modal</small>
                <strong>${totalStor > 0 ? formatRp(totalStor) : 'Rp -'}</strong>
              </div>
              <div class="stepper stepper-plus-only">
                <span class="step-val" title="Barang Laku">${p.laku}</span>
                <button type="button" class="step-btn plus" data-step="1" data-id="${p.id}" ${(isLocked || sisa <= 0) ? 'disabled' : ''} aria-label="Tambah laku">+</button>
              </div>
            </div>
          </article>
        `;
      }).join('');
    } else {
      let sumAwal = 0, sumLaku = 0, sumAkhir = 0, sumStor = 0, sumLaba = 0;
      let lastCat = null;
      const rows = [];

      for (const p of items) {
        const isLocked = Boolean(accessibleSet && !accessibleSet.has(p.id));
        const cat = isLocked ? 'Terkunci (Khusus Paket Pro)' : (p.category || 'Umum');
        if (cat !== lastCat) {
          rows.push(`<tr class="cat-divider"><td colspan="9">${escHtml(cat)}</td></tr>`);
          lastCat = cat;
        }
        const sisa = Math.max(0, p.stokAwal - p.laku);
        const { totalStor, totalLaba: laba } = getProductLockedTotals(p);

        sumAwal += p.stokAwal; sumLaku += p.laku; sumAkhir += sisa; sumStor += totalStor; sumLaba += laba;

        rows.push(`
          <tr class="${isLocked ? 'is-pro-locked' : ''}" ${isLocked ? `data-locked-prod="${p.id}"` : `data-drag-prod="${p.id}"`}>
            <td class="prod-name-cell"><strong>${escHtml(p.name)}</strong> ${isLocked ? `<span class="locked-prod-pill">${lockSvg}<span>Pro</span></span>` : ''}</td>
            <td class="num">${formatRp(p.stor)}</td>
            <td class="num">${formatRp(p.jual)}</td>
            <td class="num">${p.stokAwal}</td>
            <td class="center">
              <div class="table-stepper">
                <span style="min-width:22px;display:inline-block;font-weight:800">${p.laku}</span>
                <button type="button" class="table-step-btn plus" data-step="1" data-id="${p.id}" ${(isLocked || sisa <= 0) ? 'disabled' : ''} aria-label="Tambah laku">+</button>
              </div>
            </td>
            <td class="num"><span class="stock-pill ${sisa === 0 ? 'empty' : sisa === 1 ? 'low' : ''}">${sisa}</span></td>
            <td class="num"><strong>${totalStor > 0 ? formatRp(totalStor) : 'Rp -'}</strong></td>
            <td class="num text-green">${laba > 0 ? formatRp(laba) : '-'}</td>
            <td class="center">
              <div class="prod-actions" style="justify-content:center">
                ${isLocked ? '' : `
                  <button type="button" class="restock-mini-btn" data-restock="${p.id}" title="Restock">+Stok</button>
                  <button type="button" class="mini-icon-btn" data-edit="${p.id}" title="Edit">&#9998;</button>
                `}
                ${isOwnerRole() ? `<button type="button" class="mini-icon-btn danger" data-del="${p.id}" title="Hapus">&times;</button>` : ''}
              </div>
            </td>
          </tr>
        `);
      }

      $('#stockTableBody').innerHTML = rows.join('');
      $('#stockTableFoot').innerHTML = `
        <tr>
          <td colspan="3">TOTAL (${items.length} produk)</td>
          <td class="num">${sumAwal}</td>
          <td class="center">${sumLaku}</td>
          <td class="num">${sumAkhir}</td>
          <td class="num">${formatRp(sumStor)}</td>
          <td class="num text-green">${formatRp(sumLaba)}</td>
          <td></td>
        </tr>
      `;
    }
  }

  function getActivityVisual(act) {
    const pencilSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
    const trashSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>`;
    const boxSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`;
    const checkSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;

    const amt = Number(act.amount_delta) || 0;
    const qty = Number(act.qty_delta) || 0;

    switch (act.action_type) {
      case 'sale_add':
        return {
          iconCls: 'lime',
          iconHtml: '+',
          badgeCls: 'in',
          badgeText: amt > 0 ? `+${formatRp(amt)}` : `+${Math.abs(qty)} pcs`
        };
      case 'sale_sub':
        return {
          iconCls: 'out',
          iconHtml: '&minus;',
          badgeCls: 'out',
          badgeText: amt < 0 ? `-${formatRp(Math.abs(amt))}` : `-${Math.abs(qty)} pcs`
        };
      case 'restock':
        return {
          iconCls: 'info',
          iconHtml: boxSvg,
          badgeCls: 'teal',
          badgeText: `+${Math.abs(qty)} pcs`
        };
      case 'product_create':
        return {
          iconCls: 'in',
          iconHtml: boxSvg,
          badgeCls: 'neutral',
          badgeText: qty > 0 ? `${qty} pcs` : 'Baru'
        };
      case 'product_update':
        return { iconCls: 'info', iconHtml: pencilSvg, badgeCls: 'neutral', badgeText: 'Diubah' };
      case 'product_delete':
        return { iconCls: 'out', iconHtml: trashSvg, badgeCls: 'out', badgeText: 'Dihapus' };
      case 'cashflow_create':
        return {
          iconCls: amt >= 0 ? 'in' : 'out',
          iconHtml: amt >= 0 ? '+' : '&minus;',
          badgeCls: amt >= 0 ? 'in' : 'out',
          badgeText: `${amt >= 0 ? '+' : '-'}${formatRp(Math.abs(amt))}`
        };
      case 'cashflow_update':
        return {
          iconCls: 'info',
          iconHtml: pencilSvg,
          badgeCls: amt === 0 ? 'neutral' : (amt > 0 ? 'in' : 'out'),
          badgeText: amt === 0 ? 'Diubah' : `${amt > 0 ? '+' : '-'}${formatRp(Math.abs(amt))}`
        };
      case 'cashflow_delete':
        return {
          iconCls: 'out',
          iconHtml: trashSvg,
          badgeCls: 'out',
          badgeText: 'Dihapus'
        };
      case 'stor_paid_toggle':
        return {
          iconCls: 'info',
          iconHtml: checkSvg,
          badgeCls: 'teal',
          badgeText: act.after_data?.storPaid ? 'Lunas' : 'Belum'
        };
      case 'store_rename':
        return { iconCls: 'info', iconHtml: pencilSvg, badgeCls: 'neutral', badgeText: 'Usaha' };
      default:
        return { iconCls: 'info', iconHtml: checkSvg, badgeCls: 'neutral', badgeText: '' };
    }
  }

  function renderCashflow() {
    const md = getActiveMonthData();
    const stats = computeMonthStats(md);

    setSmartRp($('#cfTotalIn'), stats.totalMasuk);
    $('#cfInDetail').textContent = `Omzet ${formatRp(stats.omzet)} + Lainnya ${formatRp(stats.cashIn)}`;

    setSmartRp($('#cfTotalOut'), stats.totalKeluar);
    $('#cfOutDetail').textContent = `Modal ${formatRp(stats.totalStor)} + Pengeluaran ${formatRp(stats.cashOut)}`;

    setSmartRp($('#cfNetBalance'), stats.labaBersih);

    // Merge real activity logs for this month (+ usaha-level events) with any legacy cashflows created before activity_logs existed
    const allActivities = Array.isArray(state.activities) ? state.activities : [];
    const loggedCashflowIds = new Set(
      allActivities
        .filter((a) => a.action_type === 'cashflow_create' && a.target_id)
        .map((a) => a.target_id)
    );
    const liveCashflowIds = new Set((md.cashflows || []).map((t) => t.id));

    const monthActivities = allActivities
      .filter((a) => a.month_id === md.id || a.month_id === null)
      .map((a) => ({ kind: 'activity', sortTime: a.created_at || '', data: a }));

    const legacyCashflows = (md.cashflows || [])
      .filter((tx) => !loggedCashflowIds.has(tx.id))
      .map((tx) => ({
        kind: 'legacy_cashflow',
        sortTime: (tx.date || '') + 'T00:00:00Z',
        data: tx
      }));

    let feed = [...monthActivities, ...legacyCashflows].sort((a, b) =>
      String(b.sortTime).localeCompare(String(a.sortTime))
    );

    if (cashFilter !== 'all') {
      feed = feed.filter((item) => {
        const cat = item.kind === 'activity' ? (item.data.category || 'lainnya') : 'transaksi';
        return cat === cashFilter;
      });
    }

    const wrap = $('#cashflowList');
    const pager = $('#activityPagination');
    if (feed.length === 0) {
      wrap.innerHTML = `<div class="empty-state">Belum ada riwayat aktivitas pada periode ini.<br/>Semua aktivitas barang laku, restock, produk, transaksi, dan perubahan penting akan tercatat otomatis di sini.</div>`;
      if (pager) {
        pager.innerHTML = '';
        pager.classList.add('hidden');
      }
      return;
    }

    const totalLogs = feed.length;
    const totalPages = Math.max(1, Math.ceil(totalLogs / ACTIVITY_PAGE_SIZE));
    if (activityPage > totalPages) activityPage = totalPages;
    if (activityPage < 1) activityPage = 1;
    const startIdx = (activityPage - 1) * ACTIVITY_PAGE_SIZE;
    const endIdx = Math.min(totalLogs, startIdx + ACTIVITY_PAGE_SIZE);
    const pageFeed = feed.slice(startIdx, endIdx);

    const owner = isOwnerRole();
    const proActive = isProPlan();
    const editSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
    const restoreSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;
    const trashSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>`;
    const invoiceSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M12 18v-6"/><path d="m9.5 15.5 2.5 2.5 2.5-2.5"/></svg>`;
    const lockMiniSvg = `<svg class="invoice-lock-dot" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;

    wrap.innerHTML = pageFeed.map((item) => {
      if (item.kind === 'legacy_cashflow') {
        const tx = item.data;
        const isIn = tx.type === 'in';
        return `
          <div class="tx-item">
            <div class="tx-left">
              <div class="tx-icon ${isIn ? 'in' : 'out'}">${isIn ? '+' : '&minus;'}</div>
              <div class="tx-body">
                <div class="tx-desc">${escHtml(tx.desc)}</div>
                <div class="tx-date">${isIn ? 'Pemasukan' : 'Pengeluaran'} | Tanggal ${formatDateID(tx.date)}</div>
              </div>
            </div>
            <div class="tx-right">
              <span class="tx-amount ${isIn ? 'in' : 'out'}">${isIn ? '+' : '-'}${formatRp(tx.amount)}</span>
              ${owner ? `
                <div class="tx-actions">
                  <button type="button" class="mini-icon-btn" data-edit-tx="${tx.id}" title="Ubah catatan" aria-label="Ubah catatan">${editSvg}</button>
                  <button type="button" class="mini-icon-btn danger" data-del-tx="${tx.id}" title="Hapus catatan" aria-label="Hapus catatan">&times;</button>
                </div>
              ` : ''}
            </div>
          </div>
        `;
      }

      const act = item.data;
      const cancelled = isActivityCancelled(act);
      const vis = getActivityVisual(act);
      const roleTag = act.actor_role === 'staff' ? 'Staf' : 'Pemilik';
      const actorText = act.actor_email || act.actor_name || 'Pengguna';
      const timeText = formatDateTimeShortID(act.created_at);
      const canEditCashflow = !cancelled && owner && act.action_type === 'cashflow_create' && act.target_id && liveCashflowIds.has(act.target_id);
      const allowInvoice = !cancelled && act.action_type === 'sale_add';
      const allowCancel = canCancelActivity(act);
      const allowRestore = canRestoreActivity(act);
      const allowHardDelete = owner && act.action_type !== 'month_create' && act.action_type !== 'month_delete';

      let cancelBadgeHtml = '';
      if (cancelled) {
        const cancelRoleLabel = act.cancelled_by_role === 'owner' ? 'Dibatalkan oleh Pemilik' : 'Dibatalkan oleh Staf';
        const cancelWho = act.cancelled_by_name || act.cancelled_by_email || '';
        const cancelWhen = act.cancelled_at ? ` | ${formatDateTimeShortID(act.cancelled_at)}` : '';
        cancelBadgeHtml = `<div class="act-cancel-badge">${escHtml(cancelRoleLabel)}${cancelWho ? ` (${escHtml(cancelWho)})` : ''}${escHtml(cancelWhen)}</div>`;
      }

      const invoiceBtnHtml = allowInvoice
        ? `<button type="button" class="mini-icon-btn invoice ${proActive ? '' : 'is-locked'}" data-download-invoice="${act.id}" title="${proActive ? 'Unduh Invoice (PDF)' : 'Unduh Invoice (Khusus Pro)'}" aria-label="${proActive ? 'Unduh Invoice' : 'Unduh Invoice Khusus Pro'}">${invoiceSvg}${proActive ? '' : lockMiniSvg}</button>`
        : '';

      const buttonsHtml = [
        invoiceBtnHtml,
        canEditCashflow ? `<button type="button" class="mini-icon-btn" data-edit-tx="${act.target_id}" title="Ubah transaksi" aria-label="Ubah transaksi">${editSvg}</button>` : '',
        allowCancel ? `<button type="button" class="mini-icon-btn danger" data-cancel-activity="${act.id}" title="Batalkan aktivitas (Coret)" aria-label="Batalkan aktivitas">&times;</button>` : '',
        allowRestore ? `<button type="button" class="mini-icon-btn restore" data-restore-activity="${act.id}" title="Kembalikan aktivitas seperti semula" aria-label="Kembalikan aktivitas">${restoreSvg}</button>` : '',
        allowHardDelete ? `<button type="button" class="mini-icon-btn danger" data-hard-delete-activity="${act.id}" title="Hapus permanen salah input (Khusus Pemilik)" aria-label="Hapus permanen aktivitas">${trashSvg}</button>` : ''
      ].filter(Boolean).join('');
      const hasFooter = Boolean(vis.badgeText || buttonsHtml);

      return `
        <div class="tx-item ${cancelled ? 'is-cancelled' : ''}">
          <div class="tx-left">
            <div class="tx-icon ${vis.iconCls}">${vis.iconHtml}</div>
            <div class="tx-body">
              <div class="tx-desc">${escHtml(act.title)}</div>
              ${act.detail ? `<div class="tx-date">${escHtml(act.detail)}</div>` : ''}
              <div class="act-actor-meta">${roleTag} | ${escHtml(actorText)} | ${escHtml(timeText)}</div>
              ${cancelBadgeHtml}
            </div>
          </div>
          ${hasFooter ? `
            <div class="tx-right">
              ${vis.badgeText ? `<span class="tx-amount ${vis.badgeCls}">${vis.badgeText}</span>` : ''}
              ${buttonsHtml ? `<div class="tx-actions">${buttonsHtml}</div>` : ''}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');

    if (pager) {
      const pageNums = [];
      for (let pNum = 1; pNum <= totalPages; pNum++) {
        if (pNum === 1 || pNum === totalPages || Math.abs(pNum - activityPage) <= 1) {
          pageNums.push(pNum);
        } else if (pageNums[pageNums.length - 1] !== '...') {
          pageNums.push('...');
        }
      }
      const numsHtml = pageNums.map((n) => (
        n === '...'
          ? `<span class="act-page-ellipsis">...</span>`
          : `<button type="button" class="act-page-num ${n === activityPage ? 'active' : ''}" data-act-page="${n}" aria-label="Halaman ${n}">${n}</button>`
      )).join('');

      pager.classList.remove('hidden');
      pager.innerHTML = `
        <button type="button" class="act-page-arrow" data-act-page="${activityPage - 1}" ${activityPage <= 1 ? 'disabled' : ''} title="Halaman sebelumnya" aria-label="Halaman sebelumnya">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <div class="act-page-center">
          <div class="act-page-nums">${numsHtml}</div>
          <div class="act-page-meta">Halaman ${activityPage} / ${totalPages} (${startIdx + 1}-${endIdx} dari ${totalLogs} log)</div>
        </div>
        <button type="button" class="act-page-arrow" data-act-page="${activityPage + 1}" ${activityPage >= totalPages ? 'disabled' : ''} title="Halaman berikutnya" aria-label="Halaman berikutnya">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
        </button>
      `;
    }
  }

  function computeDailySnapshot(dateStr) {
    const acts = (state?.activities || []).filter(
      (a) => !a.is_cancelled && (a.action_type === 'sale_add' || a.action_type === 'sale_sub') && a.tx_date === dateStr
    );
    const liveProductById = new Map();
    for (const m of Object.values(state?.months || {})) {
      for (const p of (m.products || [])) liveProductById.set(p.id, p);
    }

    const byProd = new Map();
    for (let i = acts.length - 1; i >= 0; i--) {
      const a = acts[i];
      const snap = a.after_data || a.before_data || {};
      const pid = a.target_id || snap.productId || snap.name || a.id;
      const live = liveProductById.get(pid);
      const name = live?.name || snap.name || a.title.replace(/^(Barang Laku|Kurangi Laku):\s*/i, '');
      const category = live?.category || snap.category || 'Umum';
      const dq = Number(a.qty_delta) || 0;
      const unitStor = Number(snap.snapUnitStor ?? snap.stor ?? live?.stor ?? 0);
      const unitJual = Number(snap.snapUnitJual ?? snap.jual ?? live?.jual ?? 0);
      const stokAwal = Number(live?.stokAwal ?? snap.stokAwal ?? 0);
      const sisa = live ? Math.max(0, live.stokAwal - live.laku) : Math.max(0, stokAwal - Number(snap.laku || 0));

      if (!byProd.has(pid)) {
        byProd.set(pid, { name, category, stor: unitStor, jual: unitJual, stokAwal, laku: 0, sisa, totalStor: 0, totalOmzet: 0, totalLaba: 0 });
      }
      const row = byProd.get(pid);
      const dOmzet = (a.after_data && a.after_data.deltaOmzet !== undefined)
        ? Number(a.after_data.deltaOmzet)
        : (a.amount_delta ? Number(a.amount_delta) : dq * unitJual);
      const dStor = (a.after_data && a.after_data.deltaModal !== undefined)
        ? Number(a.after_data.deltaModal)
        : dq * unitStor;
      if (unitStor) row.stor = unitStor;
      if (unitJual) row.jual = unitJual;
      row.laku += dq;
      row.totalStor += dStor;
      row.totalOmzet += dOmzet;
      row.totalLaba = row.totalOmzet - row.totalStor;
    }

    const soldProducts = [...byProd.values()]
      .filter((r) => r.laku > 0)
      .sort((a, b) => b.laku - a.laku || b.totalOmzet - a.totalOmzet);

    let omzet = 0, totalStor = 0, totalLaku = 0;
    for (const r of soldProducts) {
      omzet += r.totalOmzet;
      totalStor += r.totalStor;
      totalLaku += r.laku;
    }
    const marginJual = omzet - totalStor;

    const cashflows = [];
    let cashIn = 0, cashOut = 0;
    for (const m of Object.values(state?.months || {})) {
      for (const tx of (m.cashflows || [])) {
        if (tx.date === dateStr) {
          cashflows.push(tx);
          const amt = Math.max(0, Number(tx.amount) || 0);
          if (tx.type === 'in') cashIn += amt;
          else cashOut += amt;
        }
      }
    }

    const labaBersih = (omzet + cashIn) - (totalStor + cashOut);
    const activeMd = getActiveMonthData();
    const activeStats = activeMd ? computeMonthStats(activeMd) : { totalSisaStok: 0, totalStokAwal: 0, productCount: 0 };

    return {
      stats: {
        omzet, totalStor, marginJual, totalLaku,
        totalStokAwal: activeStats.totalStokAwal,
        totalSisaStok: activeStats.totalSisaStok,
        productCount: soldProducts.length,
        cashIn, cashOut, labaBersih
      },
      products: soldProducts,
      soldProducts,
      cashflows
    };
  }

  function buildRecapDataset() {
    const allMonthKeys = Object.keys(state.months || {}).sort();

    if (recapMode === 'daily') {
      const targetDate = recapDate || todayISO();
      const dayData = computeDailySnapshot(targetDate);
      const chartSeries = [];
      for (let offset = -6; offset <= 0; offset++) {
        const dIso = addDaysISO(targetDate, offset);
        const snap = offset === 0 ? dayData : computeDailySnapshot(dIso);
        chartSeries.push({
          label: formatShortDayID(dIso),
          fullLabel: formatDateID(dIso),
          attrName: 'data-pick-date',
          attrVal: dIso,
          active: dIso === targetDate,
          omzet: snap.stats.omzet,
          modal: snap.stats.totalStor,
          laba: snap.stats.labaBersih
        });
      }

      return {
        mode: 'daily',
        periodTitle: formatDateID(targetDate),
        reportKindTitle: 'REKAP HARIAN',
        fileSlug: `Harian_${targetDate}`,
        chartTitle: 'Grafik Penjualan 7 Hari Terakhir',
        chartDesc: `Omzet vs Modal vs Laba Bersih hingga ${formatDateID(targetDate)}`,
        summaryTitle: `Ringkasan ${formatDateID(targetDate)}`,
        topTitle: 'Produk Terlaris Hari Ini',
        tableDesc: `Daftar produk terjual berdasarkan riwayat aktivitas pada ${formatDateID(targetDate)}.`,
        emptySoldText: 'Belum ada aktivitas penjualan tercatat pada tanggal ini.',
        storPaidBadge: '',
        stats: dayData.stats,
        products: dayData.products,
        soldProducts: dayData.soldProducts,
        cashflows: dayData.cashflows,
        chartSeries
      };
    }

    if (recapMode === 'yearly') {
      const yearStr = recapYear || state.activeMonth.slice(0, 4);
      const yearKeys = allMonthKeys.filter((k) => k.startsWith(yearStr + '-'));

      let omzet = 0, totalStor = 0, totalLaku = 0, cashIn = 0, cashOut = 0;
      const mergedProd = new Map();
      const allYearCashflows = [];
      const chartSeries = [];

      for (const k of yearKeys) {
        const m = state.months[k];
        const st = computeMonthStats(m);
        omzet += st.omzet;
        totalStor += st.totalStor;
        totalLaku += st.totalLaku;
        cashIn += st.cashIn;
        cashOut += st.cashOut;

        chartSeries.push({
          label: formatShortMonth(k),
          fullLabel: formatMonthLabel(k),
          attrName: 'data-pick-month',
          attrVal: k,
          active: k === state.activeMonth,
          omzet: st.omzet,
          modal: st.totalStor,
          laba: st.labaBersih
        });

        for (const tx of (m.cashflows || [])) allYearCashflows.push(tx);

        for (const p of (m.products || [])) {
          const normKey = p.name.trim().toLowerCase();
          const laku = Math.max(0, Number(p.laku) || 0);
          const sisa = Math.max(0, (Number(p.stokAwal) || 0) - laku);
          const { totalStor: pStor, totalOmzet: pOmzet } = getProductLockedTotals(p);

          if (!mergedProd.has(normKey)) {
            mergedProd.set(normKey, {
              name: p.name,
              category: p.category || 'Umum',
              stor: Number(p.stor) || 0,
              jual: Number(p.jual) || 0,
              stokAwal: Number(p.stokAwal) || 0,
              laku: 0,
              sisa,
              totalStor: 0,
              totalOmzet: 0,
              totalLaba: 0
            });
          }
          const rec = mergedProd.get(normKey);
          rec.stor = Number(p.stor) || rec.stor;
          rec.jual = Number(p.jual) || rec.jual;
          rec.stokAwal = Number(p.stokAwal) || 0;
          rec.sisa = sisa;
          rec.laku += laku;
          rec.totalStor += pStor;
          rec.totalOmzet += pOmzet;
          rec.totalLaba = rec.totalOmzet - rec.totalStor;
        }
      }

      const latestMonth = yearKeys.length ? state.months[yearKeys[yearKeys.length - 1]] : null;
      const latestStats = latestMonth ? computeMonthStats(latestMonth) : { totalStokAwal: 0, totalSisaStok: 0, productCount: 0 };
      const marginJual = omzet - totalStor;
      const labaBersih = (omzet + cashIn) - (totalStor + cashOut);
      const products = [...mergedProd.values()];
      const soldProducts = products
        .filter((p) => p.laku > 0)
        .sort((a, b) => b.laku - a.laku || b.totalOmzet - a.totalOmzet);

      return {
        mode: 'yearly',
        periodTitle: `Tahun ${yearStr}`,
        reportKindTitle: 'REKAP TAHUNAN',
        fileSlug: `Tahunan_${yearStr}`,
        chartTitle: `Grafik Perbandingan Tahun ${yearStr}`,
        chartDesc: `Omzet vs Modal vs Laba Bersih tiap bulan di tahun ${yearStr} (${yearKeys.length} bulan)`,
        summaryTitle: `Ringkasan Tahun ${yearStr}`,
        topTitle: `Produk Terlaris Tahun ${yearStr}`,
        tableDesc: `Akumulasi penjualan seluruh produk sepanjang tahun ${yearStr}.`,
        emptySoldText: `Belum ada barang terjual pada tahun ${yearStr}.`,
        storPaidBadge: '',
        stats: {
          omzet, totalStor, marginJual, totalLaku,
          totalStokAwal: latestStats.totalStokAwal,
          totalSisaStok: latestStats.totalSisaStok,
          productCount: products.length,
          cashIn, cashOut, labaBersih
        },
        products,
        soldProducts,
        cashflows: allYearCashflows,
        chartSeries
      };
    }

    // Default: monthly
    const md = getActiveMonthData();
    const stats = computeMonthStats(md);
    const label = formatMonthLabel(state.activeMonth);
    const products = md.products.map((p) => {
      const sisa = Math.max(0, p.stokAwal - p.laku);
      const { totalStor, totalOmzet, totalLaba } = getProductLockedTotals(p);
      return {
        name: p.name,
        category: p.category || 'Umum',
        stor: p.stor,
        jual: p.jual,
        stokAwal: p.stokAwal,
        laku: p.laku,
        sisa,
        totalStor,
        totalOmzet,
        totalLaba
      };
    });
    const soldProducts = products
      .filter((p) => p.laku > 0)
      .sort((a, b) => b.laku - a.laku || b.totalOmzet - a.totalOmzet);

    const chartSeries = allMonthKeys.map((k) => {
      const st = computeMonthStats(state.months[k]);
      return {
        label: formatShortMonth(k),
        fullLabel: formatMonthLabel(k),
        attrName: 'data-pick-month',
        attrVal: k,
        active: k === state.activeMonth,
        omzet: st.omzet,
        modal: st.totalStor,
        laba: st.labaBersih
      };
    });

    return {
      mode: 'monthly',
      periodTitle: label,
      reportKindTitle: 'REKAP BULANAN',
      fileSlug: state.activeMonth,
      chartTitle: 'Grafik Perbandingan Bulanan',
      chartDesc: 'Omzet vs Modal vs Laba Bersih tiap bulan',
      summaryTitle: `Ringkasan ${label}`,
      topTitle: 'Produk Terlaris Bulan Ini',
      tableDesc: `Daftar produk yang terjual pada bulan ${label}.`,
      emptySoldText: 'Belum ada barang terjual pada bulan ini.',
      storPaidBadge: '',
      stats,
      products,
      soldProducts,
      cashflows: md.cashflows || [],
      chartSeries
    };
  }

  function renderRecap() {
    // Sync filter controls visibility & values
    $$('[data-recap-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.recapMode === recapMode);
    });

    const dateInput = $('#recapDateInput');
    if (dateInput) {
      dateInput.classList.toggle('hidden', recapMode !== 'daily');
      if (!recapDate) recapDate = todayISO();
      if (dateInput.value !== recapDate) dateInput.value = recapDate;
    }

    const yearWrap = $('#recapYearWrap');
    const yearSel = $('#recapYearSelect');
    if (yearWrap && yearSel) {
      yearWrap.classList.toggle('hidden', recapMode !== 'yearly');
      const yearsSet = new Set(Object.keys(state.months || {}).map((k) => k.slice(0, 4)));
      yearsSet.add(String(new Date().getFullYear()));
      const years = [...yearsSet].sort().reverse();
      if (!years.includes(recapYear)) recapYear = years[0];
      yearSel.innerHTML = years
        .map((y) => `<option value="${y}" ${y === recapYear ? 'selected' : ''}>Tahun ${y}</option>`)
        .join('');
    }

    const ds = buildRecapDataset();
    const { stats, soldProducts, chartSeries } = ds;

    $('#recapChartTitle').textContent = ds.chartTitle;
    $('#recapChartDesc').textContent = ds.chartDesc;
    $('#recapMonthTitle').textContent = ds.summaryTitle;
    $('#recapTopTitle').textContent = ds.topTitle;
    $('#recapTableDesc').textContent = ds.tableDesc;
    $('#printTitle').textContent = `${state.storeName || 'Stokar'} | ${ds.reportKindTitle}`;
    $('#printPeriodLabel').textContent = `Periode: ${ds.periodTitle} | Stokar (Catat & Profit) | Dicetak ${new Date().toLocaleDateString('id-ID')}`;

    const chartEl = $('#monthlyChart');
    if (chartSeries.length === 0) {
      chartEl.innerHTML = `<div class="empty-state" style="width:100%">Belum ada data grafik untuk periode ini.</div>`;
    } else {
      const maxVal = Math.max(10000, ...chartSeries.map((s) => Math.max(s.omzet, s.modal, Math.abs(s.laba))));
      chartEl.innerHTML = chartSeries.map((s) => {
        const hOmzet = Math.max(4, Math.round((s.omzet / maxVal) * 130));
        const hStor = Math.max(4, Math.round((s.modal / maxVal) * 130));
        const hLaba = Math.max(4, Math.round((Math.max(0, s.laba) / maxVal) * 130));
        return `
          <div class="chart-group ${s.active ? 'active' : ''}" ${s.attrName}="${s.attrVal}" style="cursor:pointer" title="Klik untuk lihat ${escHtml(s.fullLabel)}">
            <div class="chart-bars">
              <div class="bar lime" style="height:${hOmzet}px" title="Omzet: ${formatRp(s.omzet)}"></div>
              <div class="bar teal" style="height:${hStor}px" title="Modal: ${formatRp(s.modal)}"></div>
              <div class="bar green" style="height:${hLaba}px" title="Laba: ${formatRp(s.laba)}"></div>
            </div>
            <span class="chart-label">${escHtml(s.label)}</span>
          </div>
        `;
      }).join('');
    }

    const periodShort = ds.mode === 'daily' ? 'Hari Ini' : (ds.mode === 'yearly' ? 'Tahun Ini' : 'Bulan Ini');
    $('#recapSummaryList').innerHTML = `
      <div class="recap-dl-row"><dt>${ds.mode === 'daily' ? 'Produk Terjual' : 'Total Jenis Produk'}</dt><dd>${stats.productCount} produk</dd></div>
      <div class="recap-dl-row"><dt>Total Barang Terjual</dt><dd>${stats.totalLaku} pcs</dd></div>
      <div class="recap-dl-row"><dt>Total Sisa Stok Akhir</dt><dd>${stats.totalSisaStok} pcs</dd></div>
      <div class="recap-dl-row"><dt>Omzet</dt><dd>${formatRp(stats.omzet)}</dd></div>
      <div class="recap-dl-row"><dt>Modal</dt><dd>${formatRp(stats.totalStor)} ${ds.storPaidBadge}</dd></div>
      <div class="recap-dl-row"><dt>Margin Penjualan</dt><dd>${formatRp(stats.marginJual)}</dd></div>
      <div class="recap-dl-row"><dt>Pemasukan Kas Lain</dt><dd>+${formatRp(stats.cashIn)}</dd></div>
      <div class="recap-dl-row"><dt>Pengeluaran Kas Lain</dt><dd>-${formatRp(stats.cashOut)}</dd></div>
      <div class="recap-dl-row"><dt>Laba / Saldo Bersih ${periodShort}</dt><dd class="text-green">${formatRp(stats.labaBersih)}</dd></div>
    `;

    const topWrap = $('#topProductsList');
    if (soldProducts.length === 0) {
      topWrap.innerHTML = `<div class="empty-state">${escHtml(ds.emptySoldText)}</div>`;
    } else {
      topWrap.innerHTML = soldProducts.slice(0, 5).map((p, i) => `
        <div class="top-row">
          <span class="top-rank">${i + 1}</span>
          <div class="top-info">
            <div class="top-name" data-full-name="${escHtml(p.name)}">${escHtml(p.name)}</div>
            <div class="top-sub">${p.laku} pcs laku | Modal ${formatRp(p.totalStor)}</div>
          </div>
          <strong class="text-green">+${formatRp(p.totalLaba)}</strong>
        </div>
      `).join('');
    }

    const tbody = $('#recapTableBody');
    const tfoot = $('#recapTableFoot');
    if (soldProducts.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="center" style="padding:24px;color:var(--text-muted)">${escHtml(ds.emptySoldText)}</td></tr>`;
      tfoot.innerHTML = '';
    } else {
      tbody.innerHTML = soldProducts.map((p) => `
        <tr>
          <td class="prod-name-cell"><strong>${escHtml(p.name)}</strong></td>
          <td class="num">${formatRp(p.stor)}</td>
          <td class="num">${formatRp(p.jual)}</td>
          <td class="num">${p.stokAwal}</td>
          <td class="num"><strong>${p.laku}</strong></td>
          <td class="num">${p.sisa}</td>
          <td class="num"><strong>${formatRp(p.totalStor)}</strong></td>
          <td class="num">${formatRp(p.totalOmzet)}</td>
          <td class="num text-green">${formatRp(p.totalLaba)}</td>
        </tr>
      `).join('');

      tfoot.innerHTML = `
        <tr>
          <td colspan="4">TOTAL PENJUALAN (${soldProducts.length} produk laku)</td>
          <td class="num">${stats.totalLaku}</td>
          <td class="num"></td>
          <td class="num">${formatRp(stats.totalStor)}</td>
          <td class="num">${formatRp(stats.omzet)}</td>
          <td class="num text-green">${formatRp(stats.marginJual)}</td>
        </tr>
      `;
    }
  }

  function renderAll(includeShell = false) {
    if (!state || !getActiveMonthData()) return;
    if (includeShell) {
      renderBrandAndAccount();
      renderMonthSelector();
    }
    renderNotifications();
    saveWorkspaceCache();
    if (activeTab === 'dashboard') renderDashboard();
    else if (activeTab === 'stock') renderStock();
    else if (activeTab === 'cashflow') renderCashflow();
    else if (activeTab === 'recap') renderRecap();
  }

  // ================= UNIFIED DRAG & DROP (PRODUCTS & CATEGORIES) =================
  function persistCategoryOrderFromDOM(container) {
    if (!container || !state) return;
    const domCats = [...container.querySelectorAll('[data-drag-cat]')]
      .map((el) => el.dataset.dragCat)
      .filter(Boolean);
    if (!domCats.length) return;

    const rest = (state.categoryOrder || []).filter(
      (c) => !domCats.some((dc) => dc.toLowerCase() === String(c).toLowerCase())
    );
    state.categoryOrder = [...domCats, ...rest];
    saveWorkspaceCache();
    renderCategoryFilter();

    if (sb && activeTenant && isOwnerRole()) {
      activeTenant.category_order = state.categoryOrder;
      sb.from('tenants')
        .update({ category_order: state.categoryOrder })
        .eq('id', activeTenant.id)
        .then(() => {});
    }
  }

  function persistProductOrderFromDOM(container, draggedId) {
    const md = getActiveMonthData();
    if (!container || !md) return;
    const domIds = [...container.querySelectorAll('[data-drag-prod]')]
      .map((el) => el.dataset.dragProd)
      .filter(Boolean);
    if (domIds.length < 2) return;

    const idSet = new Set(domIds);
    const byId = new Map(md.products.map((p) => [p.id, p]));
    const slotIndices = [];
    md.products.forEach((p, idx) => {
      if (idSet.has(p.id)) slotIndices.push(idx);
    });
    if (slotIndices.length !== domIds.length) return;

    let changed = false;
    slotIndices.forEach((slotIdx, i) => {
      const nextProd = byId.get(domIds[i]);
      if (nextProd && md.products[slotIdx] !== nextProd) {
        md.products[slotIdx] = nextProd;
        changed = true;
      }
    });
    if (!changed) return;

    const nowIso = new Date().toISOString();
    const toSync = [];
    md.products.forEach((p, idx) => {
      const prevOrder = p.sortOrder;
      p.sortOrder = idx;
      if (p.id === draggedId) {
        p.lastAccessedAt = nowIso;
        toSync.push({ id: p.id, sort_order: idx, last_accessed_at: nowIso });
      } else if (prevOrder !== idx && !isProductLockedByFree(p)) {
        toSync.push({ id: p.id, sort_order: idx });
      }
    });

    saveWorkspaceCache();
    if (activeTab === 'stock' && stockViewMode === 'table') {
      renderStock();
    }

    if (sb && activeTenant && toSync.length > 0) {
      Promise.all(
        toSync.map((row) => {
          const payload = { sort_order: row.sort_order };
          if (row.last_accessed_at) payload.last_accessed_at = row.last_accessed_at;
          return sb.from('products').update(payload).eq('id', row.id).eq('tenant_id', activeTenant.id);
        })
      ).catch(() => {});
    }
  }

  function isElementTextClamped(el) {
    if (!el) return false;
    return (el.scrollHeight > el.clientHeight + 1) || (el.scrollWidth > el.clientWidth + 1);
  }

  let hideFullNameTooltipImmediate = () => {};

  function initFullNamePreviewEngine() {
    let tipEl = null;
    let hoverTimer = null;
    let holdTimer = null;
    let lingerTimer = null;
    let activeTarget = null;
    let holdPointerId = null;
    let startX = 0;
    let startY = 0;
    let showingByHold = false;

    const ensureTipEl = () => {
      if (tipEl) return tipEl;
      tipEl = document.createElement('div');
      tipEl.id = 'fullNameTooltip';
      tipEl.className = 'fullname-tooltip';
      tipEl.setAttribute('role', 'tooltip');
      document.body.appendChild(tipEl);
      return tipEl;
    };

    const clearTimers = () => {
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      if (lingerTimer) { clearTimeout(lingerTimer); lingerTimer = null; }
    };

    const hideTip = () => {
      clearTimers();
      activeTarget = null;
      holdPointerId = null;
      showingByHold = false;
      if (tipEl) tipEl.classList.remove('visible');
    };
    hideFullNameTooltipImmediate = hideTip;

    const showTipFor = (el) => {
      if (!el || !el.isConnected || !isElementTextClamped(el)) return;
      const fullText = (el.getAttribute('data-full-name') || el.textContent || '').trim();
      if (!fullText) return;

      const tip = ensureTipEl();
      tip.textContent = fullText;
      tip.style.left = '12px';
      tip.style.top = '-9999px';
      tip.classList.add('visible');

      const rect = el.getBoundingClientRect();
      const tipRect = tip.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      let left = rect.left;
      if (left + tipRect.width > vw - 12) left = vw - tipRect.width - 12;
      if (left < 12) left = 12;

      let top = rect.top - tipRect.height - 8;
      if (top < 10) {
        top = Math.min(vh - tipRect.height - 10, rect.bottom + 8);
      }

      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(top)}px`;
      activeTarget = el;
    };

    // Desktop Hover
    document.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse') return;
      const target = e.target.closest('[data-full-name]');
      if (!target) return;
      if (target === activeTarget) return;
      clearTimers();
      if (!isElementTextClamped(target)) {
        if (tipEl) tipEl.classList.remove('visible');
        activeTarget = null;
        return;
      }
      hoverTimer = setTimeout(() => showTipFor(target), 110);
    });

    document.addEventListener('pointerout', (e) => {
      if (e.pointerType !== 'mouse') return;
      const fromEl = e.target.closest('[data-full-name]');
      if (!fromEl) return;
      if (e.relatedTarget && fromEl.contains(e.relatedTarget)) return;
      hideTip();
    });

    // Mobile / Touch Hold
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') {
        hideTip();
        return;
      }
      const target = e.target.closest('[data-full-name]');
      if (!target || !isElementTextClamped(target)) {
        hideTip();
        return;
      }
      clearTimers();
      if (tipEl) tipEl.classList.remove('visible');
      holdPointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      showingByHold = false;
      holdTimer = setTimeout(() => {
        showingByHold = true;
        showTipFor(target);
      }, 210);
    });

    document.addEventListener('pointermove', (e) => {
      if (holdPointerId === null || e.pointerId !== holdPointerId) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 9) {
        hideTip();
      }
    });

    const endTouchHold = (e) => {
      if (holdPointerId === null) return;
      if (e && e.pointerId !== undefined && e.pointerId !== holdPointerId) return;
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      holdPointerId = null;
      if (showingByHold) {
        showingByHold = false;
        lingerTimer = setTimeout(hideTip, 950);
      }
    };

    document.addEventListener('pointerup', endTouchHold);
    document.addEventListener('pointercancel', hideTip);
    window.addEventListener('scroll', hideTip, { passive: true, capture: true });
    document.addEventListener('contextmenu', (e) => {
      const target = e.target.closest('[data-full-name]');
      if (target && isElementTextClamped(target)) {
        e.preventDefault();
      }
    });
  }

  function initDragAndDropEngine() {
    let dragCtx = null;

    const clearPending = () => {
      if (!dragCtx) return;
      if (dragCtx.timer) clearTimeout(dragCtx.timer);
      if (dragCtx.active && dragCtx.el) {
        dragCtx.el.classList.remove('is-dragging');
      }
      document.body.classList.remove('dragging-sort');
      window.removeEventListener('touchmove', onTouchMoveNonPassive);
      dragCtx = null;
    };

    const activateDrag = () => {
      if (!dragCtx || dragCtx.active) return;
      hideFullNameTooltipImmediate();
      dragCtx.active = true;
      dragCtx.el.classList.add('is-dragging');
      document.body.classList.add('dragging-sort');
      try { if (navigator.vibrate) navigator.vibrate(14); } catch { /* ignore */ }
    };

    const performSwapAt = (clientX, clientY) => {
      if (!dragCtx || !dragCtx.active) return;
      const { el, container, selector, kind } = dragCtx;

      // Edge auto-scroll
      if (kind === 'cat') {
        const barRect = container.getBoundingClientRect();
        if (clientX < barRect.left + 36) container.scrollLeft -= 10;
        else if (clientX > barRect.right - 36) container.scrollLeft += 10;
      } else {
        const vh = window.innerHeight;
        if (clientY < 58) window.scrollBy(0, -10);
        else if (clientY > vh - 72) window.scrollBy(0, 10);
      }

      el.style.pointerEvents = 'none';
      const hit = document.elementFromPoint(clientX, clientY);
      el.style.pointerEvents = '';
      if (!hit) return;

      const target = hit.closest(selector);
      if (!target || target === el || target.parentElement !== container) return;

      const tRect = target.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      let placeAfter = false;
      if (kind === 'cat') {
        placeAfter = clientX > (tRect.left + tRect.width / 2);
      } else {
        const sameRow = Math.abs(eRect.top - tRect.top) < (tRect.height * 0.45);
        placeAfter = sameRow
          ? clientX > (tRect.left + tRect.width / 2)
          : clientY > (tRect.top + tRect.height / 2);
      }

      const refNode = placeAfter ? target.nextSibling : target;
      if (refNode !== el) {
        container.insertBefore(el, refNode);
        dragCtx.moved = true;
      }
    };

    const onTouchMoveNonPassive = (e) => {
      if (!dragCtx) return;
      const t = e.touches && e.touches[0];
      if (!t) return;
      if (!dragCtx.active) {
        const dist = Math.hypot(t.clientX - dragCtx.startX, t.clientY - dragCtx.startY);
        if (dragCtx.readyOnMove && dist > 8) {
          activateDrag();
        } else if (dist > 9) {
          clearPending();
          return;
        } else {
          return;
        }
      }
      e.preventDefault();
      performSwapAt(t.clientX, t.clientY);
    };

    document.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      if (!e.isPrimary) return;

      const catItem = e.target.closest('[data-drag-cat]');
      const prodItem = catItem ? null : e.target.closest('[data-drag-prod]');
      if (!catItem && !prodItem) return;

      if (prodItem && e.target.closest('button, input, select, textarea, a, .stepper, .table-stepper, .prod-actions')) {
        return;
      }

      const el = catItem || prodItem;
      const container = el.parentElement;
      if (!container) return;

      clearPending();
      const isTouch = e.pointerType === 'touch' || e.pointerType === 'pen';
      const clampedNameEl = isTouch ? e.target.closest('[data-full-name]') : null;
      const holdingClampedName = Boolean(clampedNameEl && isElementTextClamped(clampedNameEl));
      const holdMs = catItem ? (isTouch ? 220 : 170) : (isTouch ? 220 : 0);

      dragCtx = {
        el,
        container,
        kind: catItem ? 'cat' : 'prod',
        selector: catItem ? '[data-drag-cat]' : '[data-drag-prod]',
        id: catItem ? catItem.dataset.dragCat : prodItem.dataset.dragProd,
        pointerId: e.pointerId,
        isTouch,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        readyOnMove: false,
        moved: false,
        timer: holdMs > 0 ? setTimeout(() => {
          if (!dragCtx) return;
          if (holdingClampedName) {
            dragCtx.readyOnMove = true;
          } else {
            activateDrag();
          }
        }, holdMs) : null
      };

      if (isTouch) {
        window.addEventListener('touchmove', onTouchMoveNonPassive, { passive: false });
      }
    });

    document.addEventListener('pointermove', (e) => {
      if (!dragCtx || e.pointerId !== dragCtx.pointerId) return;
      if (dragCtx.isTouch) return; // Handled in non-passive touchmove for scroll prevention

      const dist = Math.hypot(e.clientX - dragCtx.startX, e.clientY - dragCtx.startY);
      if (!dragCtx.active) {
        if (dist >= 6) {
          if (dragCtx.timer) clearTimeout(dragCtx.timer);
          activateDrag();
        } else {
          return;
        }
      }
      e.preventDefault();
      performSwapAt(e.clientX, e.clientY);
    });

    const finishDrag = (e) => {
      if (!dragCtx) return;
      if (e && e.pointerId !== undefined && e.pointerId !== dragCtx.pointerId) return;
      const ctx = dragCtx;
      clearPending();
      if (ctx.active) {
        dragSuppressClickUntil = Date.now() + 260;
        if (ctx.moved) {
          if (ctx.kind === 'cat') persistCategoryOrderFromDOM(ctx.container);
          else persistProductOrderFromDOM(ctx.container, ctx.id);
        }
      }
    };

    document.addEventListener('pointerup', finishDrag);
    document.addEventListener('pointercancel', clearPending);
    window.addEventListener('touchend', () => finishDrag());
  }

  // ================= LAZY CDN LOADER FOR EXCEL & PDF =================
  const loadedScripts = new Map();
  function loadScriptOnce(url) {
    if (loadedScripts.has(url)) return loadedScripts.get(url);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        loadedScripts.delete(url);
        reject(new Error('Gagal memuat pustaka ekspor'));
      };
      document.head.appendChild(s);
    });
    loadedScripts.set(url, p);
    return p;
  }

  function safeFileSlug(str) {
    return String(str || 'Stokar')
      .trim()
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'Stokar';
  }

  // ================= EXPORT EXCEL (.xlsx) WITH APP THEME =================
  async function exportExcel() {
    closeExportMenu();
    if (!isOwnerRole()) {
      showToast('Fitur Unduh Excel khusus untuk Pemilik usaha.');
      return;
    }
    if (!isProPlan()) {
      openUpgradeModal('Fitur Unduh Excel (.xlsx) khusus untuk Pro. Upgrade sekarang untuk ekspor laporan bulanan rapi ke Excel.');
      return;
    }
    const btn = $('#btnDownloadReport');
    const labelEl = $('#downloadReportLabel');
    if (btn) btn.disabled = true;
    if (labelEl) labelEl.textContent = 'Menyiapkan Excel...';

    try {
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js');
      const ExcelJS = window.ExcelJS;
      if (!ExcelJS) throw new Error('ExcelJS tidak tersedia');

      const ds = buildRecapDataset();
      const stats = ds.stats;
      const label = ds.periodTitle;
      const store = state.storeName || 'Stokar';
      const printed = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' });
      const exportProducts = ds.products;

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Stokar';
      wb.created = new Date();

      const FONT_NAME = 'DM Sans';
      const RP_FMT = '"Rp "#,##0;-"Rp "#,##0;"Rp 0"';
      const thinBorder = {
        top: { style: 'thin', color: { argb: 'FFDCE0E8' } },
        bottom: { style: 'thin', color: { argb: 'FFDCE0E8' } },
        left: { style: 'thin', color: { argb: 'FFDCE0E8' } },
        right: { style: 'thin', color: { argb: 'FFDCE0E8' } }
      };

      // ---- SHEET 1: Rekap ----
      const sheetName = ds.mode === 'daily' ? 'Rekap Harian' : (ds.mode === 'yearly' ? 'Rekap Tahunan' : 'Rekap Bulanan');
      const ws = wb.addWorksheet(sheetName, { views: [{ showGridLines: true }] });
      ws.columns = [
        { width: 5 },  // A: No
        { width: 28 }, // B: Produk
        { width: 16 }, // C: Kategori
        { width: 15 }, // D: Harga Modal
        { width: 15 }, // E: Harga Jual
        { width: 11 }, // F: Stok Awal
        { width: 12 }, // G: Barang Laku
        { width: 11 }, // H: Stok Akhir
        { width: 17 }, // I: Modal
        { width: 17 }, // J: Omzet
        { width: 17 }  // K: Laba
      ];

      // Title Banner (Dark Obsidian + Lime Accent)
      ws.mergeCells('A1:K1');
      const titleCell = ws.getCell('A1');
      titleCell.value = `${store.toUpperCase()} | ${ds.reportKindTitle}`;
      titleCell.font = { name: FONT_NAME, size: 15, bold: true, color: { argb: 'FFDDF759' } };
      titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A0B0E' } };
      titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      ws.getRow(1).height = 34;

      ws.mergeCells('A2:K2');
      const subCell = ws.getCell('A2');
      subCell.value = `Stokar (Catat & Profit) | Periode: ${label} | Tanggal Unduh: ${printed}`;
      subCell.font = { name: FONT_NAME, size: 10, bold: false, color: { argb: 'FFC2C6D0' } };
      subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF16181F' } };
      subCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      ws.getRow(2).height = 22;

      ws.getRow(3).height = 10;

      // 4 Color-Coded KPI Blocks (Matching App Signature Palette)
      const kpiBlocks = [
        { range: 'A4:C4', valRange: 'A5:C5', title: 'OMZET', value: stats.omzet, fmt: RP_FMT, bg: 'FFDDF759' },
        { range: 'D4:E4', valRange: 'D5:E5', title: 'SISA STOK', value: `${stats.totalSisaStok} pcs (${stats.productCount} item)`, fmt: null, bg: 'FFFF7A59' },
        { range: 'F4:H4', valRange: 'F5:H5', title: 'LABA BERSIH', value: stats.labaBersih, fmt: RP_FMT, bg: 'FF92F65B' },
        { range: 'I4:K4', valRange: 'I5:K5', title: 'MODAL', value: stats.totalStor, fmt: RP_FMT, bg: 'FF3CD1C1' }
      ];

      ws.getRow(4).height = 20;
      ws.getRow(5).height = 28;
      for (const k of kpiBlocks) {
        ws.mergeCells(k.range);
        ws.mergeCells(k.valRange);
        const topLeft = k.range.split(':')[0];
        const valLeft = k.valRange.split(':')[0];
        const cTitle = ws.getCell(topLeft);
        cTitle.value = k.title;
        cTitle.font = { name: FONT_NAME, size: 9, bold: true, color: { argb: 'FF0A0B0E' } };
        cTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: k.bg } };
        cTitle.alignment = { vertical: 'bottom', horizontal: 'left', indent: 1 };

        const cVal = ws.getCell(valLeft);
        cVal.value = k.value;
        if (k.fmt) cVal.numFmt = k.fmt;
        cVal.font = { name: FONT_NAME, size: 13, bold: true, color: { argb: 'FF0A0B0E' } };
        cVal.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: k.bg } };
        cVal.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      }

      ws.getRow(6).height = 12;

      // Table Header (Row 7)
      const headers = ['NO', 'PRODUK', 'KATEGORI', 'HARGA MODAL', 'HARGA JUAL', 'STOK AWAL', 'LAKU', 'STOK AKHIR', 'MODAL', 'OMZET', 'LABA'];
      const headerRow = ws.getRow(7);
      headerRow.height = 26;
      headers.forEach((h, i) => {
        const cell = headerRow.getCell(i + 1);
        cell.value = h;
        cell.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF121216' } };
        cell.alignment = { vertical: 'middle', horizontal: i >= 3 ? 'right' : (i === 0 ? 'center' : 'left') };
        cell.border = thinBorder;
      });

      // Product Rows (Regular Font, Zebra Fill)
      let rowIdx = 8;
      if (exportProducts.length === 0) {
        ws.mergeCells(`A${rowIdx}:K${rowIdx}`);
        const emptyCell = ws.getCell(`A${rowIdx}`);
        emptyCell.value = ds.emptySoldText;
        emptyCell.font = { name: FONT_NAME, size: 10, italic: true, color: { argb: 'FF616778' } };
        emptyCell.alignment = { vertical: 'middle', horizontal: 'center' };
        ws.getRow(rowIdx).height = 24;
        rowIdx++;
      } else {
        exportProducts.forEach((p, idx) => {
          const row = ws.getRow(rowIdx);
          row.height = 22;
          const vals = [idx + 1, p.name, p.category || 'Umum', p.stor, p.jual, p.stokAwal, p.laku, p.sisa, p.totalStor, p.totalOmzet, p.totalLaba];
          const isAlt = idx % 2 === 1;

          vals.forEach((v, colIdx) => {
            const c = row.getCell(colIdx + 1);
            c.value = v;
            c.font = {
              name: FONT_NAME,
              size: 10,
              bold: colIdx === 1 || colIdx === 10,
              color: { argb: colIdx === 10 && p.totalLaba > 0 ? 'FF128231' : 'FF101218' }
            };
            if (isAlt) {
              c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF4F5F8' } };
            }
            if ([3, 4, 8, 9, 10].includes(colIdx)) c.numFmt = RP_FMT;
            c.alignment = { vertical: 'middle', horizontal: colIdx >= 3 ? 'right' : (colIdx === 0 ? 'center' : 'left') };
            c.border = thinBorder;
          });
          rowIdx++;
        });
      }

      // Bold TOTAL Row (Soft Lime Highlight)
      const totalRow = ws.getRow(rowIdx);
      totalRow.height = 26;
      const totVals = ['', `TOTAL (${exportProducts.length} Produk)`, '', '', '', stats.totalStokAwal, stats.totalLaku, stats.totalSisaStok, stats.totalStor, stats.omzet, stats.marginJual];
      totVals.forEach((v, colIdx) => {
        const c = totalRow.getCell(colIdx + 1);
        c.value = v;
        c.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: 'FF0A0B0E' } };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDF9B4' } };
        if ([8, 9, 10].includes(colIdx)) c.numFmt = RP_FMT;
        c.alignment = { vertical: 'middle', horizontal: colIdx >= 5 ? 'right' : 'left' };
        c.border = thinBorder;
      });
      rowIdx += 2;

      // Arus Kas & Ringkasan Laba Bersih Block
      const labaLabel = ds.mode === 'daily' ? 'LABA BERSIH HARI INI' : (ds.mode === 'yearly' ? 'LABA BERSIH TAHUN INI' : 'LABA BERSIH BULAN INI');
      const summaryItems = [
        ['Omzet Penjualan', stats.omzet, false],
        ['Modal', stats.totalStor, false],
        ['Margin Penjualan', stats.marginJual, false],
        ['Pemasukan Kas Tambahan', stats.cashIn, false],
        ['Pengeluaran Kas Tambahan', -stats.cashOut, false],
        [labaLabel, stats.labaBersih, true]
      ];
      for (const [sLabel, sVal, isFinal] of summaryItems) {
        ws.mergeCells(`H${rowIdx}:I${rowIdx}`);
        ws.mergeCells(`J${rowIdx}:K${rowIdx}`);
        const lCell = ws.getCell(`H${rowIdx}`);
        const vCell = ws.getCell(`J${rowIdx}`);
        lCell.value = sLabel;
        vCell.value = sVal;
        vCell.numFmt = RP_FMT;
        const fillArgb = isFinal ? 'FF92F65B' : 'FFF4F5F8';
        lCell.font = { name: FONT_NAME, size: 10, bold: isFinal, color: { argb: 'FF0A0B0E' } };
        vCell.font = { name: FONT_NAME, size: isFinal ? 11 : 10, bold: true, color: { argb: 'FF0A0B0E' } };
        lCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
        vCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
        lCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        vCell.alignment = { vertical: 'middle', horizontal: 'right' };
        lCell.border = thinBorder;
        vCell.border = thinBorder;
        ws.getRow(rowIdx).height = isFinal ? 26 : 21;
        rowIdx++;
      }

      // ---- SHEET 2: Transaksi ----
      const wsCf = wb.addWorksheet('Transaksi', { views: [{ showGridLines: true }] });
      wsCf.columns = [
        { width: 6 },
        { width: 15 },
        { width: 16 },
        { width: 38 },
        { width: 18 }
      ];
      wsCf.mergeCells('A1:E1');
      const cfTitle = wsCf.getCell('A1');
      cfTitle.value = `${store.toUpperCase()} | CATATAN TRANSAKSI (${label})`;
      cfTitle.font = { name: FONT_NAME, size: 13, bold: true, color: { argb: 'FFDDF759' } };
      cfTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A0B0E' } };
      cfTitle.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      wsCf.getRow(1).height = 30;

      const cfHead = wsCf.getRow(3);
      cfHead.height = 24;
      ['NO', 'TANGGAL', 'TIPE', 'KETERANGAN', 'JUMLAH'].forEach((h, i) => {
        const c = cfHead.getCell(i + 1);
        c.value = h;
        c.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF121216' } };
        c.alignment = { vertical: 'middle', horizontal: i === 4 ? 'right' : (i === 0 ? 'center' : 'left') };
        c.border = thinBorder;
      });

      const txs = [...(ds.cashflows || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      if (txs.length === 0) {
        wsCf.mergeCells('A4:E4');
        const ec = wsCf.getCell('A4');
        ec.value = 'Belum ada catatan pemasukan atau pengeluaran tambahan pada periode ini.';
        ec.font = { name: FONT_NAME, size: 10, italic: true, color: { argb: 'FF616778' } };
        ec.alignment = { vertical: 'middle', horizontal: 'center' };
        wsCf.getRow(4).height = 24;
      } else {
        txs.forEach((tx, idx) => {
          const r = wsCf.getRow(4 + idx);
          r.height = 22;
          const isIn = tx.type === 'in';
          [idx + 1, tx.date || '', isIn ? 'Pemasukan' : 'Pengeluaran', tx.desc || '', isIn ? tx.amount : -tx.amount].forEach((v, ci) => {
            const c = r.getCell(ci + 1);
            c.value = v;
            c.font = {
              name: FONT_NAME,
              size: 10,
              bold: ci === 4 || ci === 2,
              color: { argb: ci === 4 || ci === 2 ? (isIn ? 'FF128231' : 'FFD9482B') : 'FF101218' }
            };
            if (ci === 4) c.numFmt = RP_FMT;
            c.alignment = { vertical: 'middle', horizontal: ci === 4 ? 'right' : (ci === 0 ? 'center' : 'left') };
            c.border = thinBorder;
          });
        });
      }

      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Rekap_${safeFileSlug(store)}_${ds.fileSlug}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('File Excel (.xlsx) berhasil diunduh.');
    } catch (err) {
      console.error(err);
      showToast('Gagal membuat file Excel: ' + (err.message || 'Periksa koneksi internet Anda.'));
    } finally {
      if (btn) btn.disabled = false;
      if (labelEl) labelEl.textContent = 'Unduh Laporan';
    }
  }

  // ================= EXPORT PDF (.pdf) WITH APP THEME =================
  async function exportPDF() {
    closeExportMenu();
    if (!isOwnerRole()) {
      showToast('Fitur Unduh PDF khusus untuk Pemilik usaha.');
      return;
    }
    if (!isProPlan()) {
      openUpgradeModal('Fitur Unduh PDF khusus untuk Pro. Upgrade sekarang untuk mengunduh laporan PDF berdesain profesional.');
      return;
    }
    const btn = $('#btnDownloadReport');
    const labelEl = $('#downloadReportLabel');
    if (btn) btn.disabled = true;
    if (labelEl) labelEl.textContent = 'Menyiapkan PDF...';

    try {
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js');
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.4/dist/jspdf.plugin.autotable.min.js');

      const { jsPDF } = window.jspdf || {};
      if (!jsPDF) throw new Error('jsPDF tidak tersedia');

      const ds = buildRecapDataset();
      const stats = ds.stats;
      const label = ds.periodTitle;
      const store = state.storeName || 'Stokar';
      const printed = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' });
      const exportProducts = ds.products;

      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageW = doc.internal.pageSize.getWidth();
      const margin = 14;
      const contentW = pageW - margin * 2;

      // 1. Dark Obsidian Header Banner with Lime Accent Strip
      doc.setFillColor(10, 11, 14);
      doc.roundedRect(margin, 12, contentW, 24, 4, 4, 'F');
      doc.setFillColor(221, 247, 89);
      doc.roundedRect(margin, 12, 3.5, 24, 1.5, 1.5, 'F');

      doc.setTextColor(221, 247, 89);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.text(`STOKAR (CATAT & PROFIT) | LAPORAN ${ds.reportKindTitle}`, margin + 8, 19);

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(15);
      doc.text(store, margin + 8, 26.5);

      doc.setTextColor(175, 180, 192);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.text(`Periode: ${label}  |  Tanggal Unduh: ${printed}`, margin + 8, 32.5);

      // 2. Hero Wide Card: Omzet (Lime #DDF759) + 3 Cards Row (Coral, Green, Teal)
      let y = 41;
      doc.setFillColor(221, 247, 89);
      doc.roundedRect(margin, y, contentW, 20, 3.5, 3.5, 'F');
      doc.setTextColor(10, 11, 14);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.text('OMZET', margin + 5, y + 6.5);
      doc.setFontSize(15.5);
      doc.text(formatRp(stats.omzet), margin + 5, y + 15);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.text(`${stats.totalLaku} pcs terjual`, pageW - margin - 5, y + 12, { align: 'right' });

      y += 23.5;
      const gap = 3.5;
      const cardW = (contentW - gap * 2) / 3;
      const subCards = [
        { title: 'SISA STOK', val: `${stats.totalSisaStok} pcs`, sub: `${stats.productCount} jenis produk`, rgb: [255, 122, 89] },
        { title: 'LABA BERSIH', val: formatRp(stats.labaBersih), sub: 'Untung jual & kas', rgb: [146, 246, 91] },
        { title: 'MODAL', val: formatRp(stats.totalStor), sub: 'Modal barang laku', rgb: [60, 209, 193] }
      ];

      subCards.forEach((sc, i) => {
        const cx = margin + i * (cardW + gap);
        doc.setFillColor(sc.rgb[0], sc.rgb[1], sc.rgb[2]);
        doc.roundedRect(cx, y, cardW, 21, 3.5, 3.5, 'F');
        doc.setTextColor(10, 11, 14);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        doc.text(sc.title, cx + 4, y + 6);
        doc.setFontSize(11);
        doc.text(sc.val, cx + 4, y + 13);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.2);
        doc.text(sc.sub, cx + 4, y + 18);
      });

      y += 27;

      // 3. Section Title: Rincian Produk & Penjualan
      doc.setTextColor(16, 18, 24);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10.5);
      doc.text('Rincian Produk & Penjualan', margin, y);
      y += 3;

      const tableRows = exportProducts.map((p, idx) => [
        String(idx + 1),
        p.name,
        formatRp(p.stor),
        formatRp(p.jual),
        String(p.stokAwal),
        String(p.laku),
        String(p.sisa),
        formatRp(p.totalStor),
        formatRp(p.totalOmzet),
        formatRp(p.totalLaba)
      ]);

      if (tableRows.length === 0) {
        tableRows.push(['-', ds.emptySoldText, '-', '-', '0', '0', '0', 'Rp 0', 'Rp 0', 'Rp 0']);
      }

      doc.autoTable({
        startY: y,
        margin: { left: margin, right: margin },
        head: [['No', 'Produk', 'Hrg Modal', 'Hrg Jual', 'Awal', 'Laku', 'Sisa', 'Modal', 'Omzet', 'Laba']],
        body: tableRows,
        foot: [['', `TOTAL (${exportProducts.length} produk)`, '', '', String(stats.totalStokAwal), String(stats.totalLaku), String(stats.totalSisaStok), formatRp(stats.totalStor), formatRp(stats.omzet), formatRp(stats.marginJual)]],
        theme: 'grid',
        styles: {
          font: 'helvetica',
          fontSize: 7.5,
          cellPadding: 2.3,
          textColor: [20, 22, 28],
          lineColor: [224, 228, 236],
          lineWidth: 0.2
        },
        headStyles: {
          fillColor: [18, 18, 22],
          textColor: [255, 255, 255],
          fontStyle: 'bold'
        },
        footStyles: {
          fillColor: [237, 249, 180],
          textColor: [10, 11, 14],
          fontStyle: 'bold'
        },
        alternateRowStyles: {
          fillColor: [246, 247, 250]
        },
        columnStyles: {
          0: { halign: 'center', cellWidth: 8 },
          1: { fontStyle: 'bold' },
          2: { halign: 'right' },
          3: { halign: 'right' },
          4: { halign: 'right', cellWidth: 10 },
          5: { halign: 'right', cellWidth: 10 },
          6: { halign: 'right', cellWidth: 10 },
          7: { halign: 'right' },
          8: { halign: 'right' },
          9: { halign: 'right', fontStyle: 'bold' }
        }
      });

      // 4. Ringkasan Arus Kas
      let fy = (doc.lastAutoTable?.finalY || y + 20) + 8;
      if (fy > 250) {
        doc.addPage();
        fy = 18;
      }

      doc.setTextColor(16, 18, 24);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10.5);
      doc.text('Ringkasan Transaksi', margin, fy);

      const pdfLabaLabel = ds.mode === 'daily' ? 'LABA BERSIH HARI INI' : (ds.mode === 'yearly' ? 'LABA BERSIH TAHUN INI' : 'LABA BERSIH BULAN INI');
      doc.autoTable({
        startY: fy + 3,
        margin: { left: margin, right: margin },
        body: [
          ['Omzet Penjualan', formatRp(stats.omzet)],
          ['Modal', formatRp(stats.totalStor)],
          ['Margin Penjualan', formatRp(stats.marginJual)],
          ['Pemasukan Kas Tambahan', `+${formatRp(stats.cashIn)}`],
          ['Pengeluaran Kas Tambahan', `-${formatRp(stats.cashOut)}`],
          [pdfLabaLabel, formatRp(stats.labaBersih)]
        ],
        theme: 'grid',
        styles: {
          font: 'helvetica',
          fontSize: 8.5,
          cellPadding: 2.8,
          textColor: [20, 22, 28],
          lineColor: [224, 228, 236],
          lineWidth: 0.2
        },
        columnStyles: {
          0: { cellWidth: contentW * 0.65 },
          1: { halign: 'right', fontStyle: 'bold' }
        },
        didParseCell: (data) => {
          if (data.row.index === 5) {
            data.cell.styles.fillColor = [146, 246, 91];
            data.cell.styles.textColor = [10, 11, 14];
            data.cell.styles.fontStyle = 'bold';
          }
        }
      });

      // Footer page numbers
      const pageCount = doc.internal.getNumberOfPages();
      for (let i = 1; i <= pageCount; i++) {
        doc.setPage(i);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.setTextColor(130, 136, 150);
        doc.text(`Stokar (Catat & Profit) | ${store} | ${label}`, margin, 290);
        doc.text(`Halaman ${i} dari ${pageCount}`, pageW - margin, 290, { align: 'right' });
      }

      doc.save(`Rekap_${safeFileSlug(store)}_${ds.fileSlug}.pdf`);
      showToast('File PDF berhasil diunduh.');
    } catch (err) {
      console.error(err);
      showToast('Gagal membuat file PDF: ' + (err.message || 'Periksa koneksi internet Anda.'));
    } finally {
      if (btn) btn.disabled = false;
      if (labelEl) labelEl.textContent = 'Unduh Laporan';
    }
  }

  // ================= EXPORT SALE INVOICE (.pdf) | PRO ONLY =================
  async function exportSaleInvoice(actId, triggerBtn = null) {
    const act = (state?.activities || []).find((a) => a.id === actId);
    if (!act || act.action_type !== 'sale_add') return;
    if (isActivityCancelled(act)) {
      showToast('Transaksi yang sudah dibatalkan tidak dapat dibuat invoice.');
      return;
    }
    if (!isProPlan()) {
      openUpgradeModal('Fitur Unduh Invoice (PDF) khusus untuk Pro. Upgrade sekarang untuk mengunduh invoice transaksi penjualan secara instan.');
      return;
    }

    if (triggerBtn) triggerBtn.disabled = true;
    showToast('Menyiapkan invoice PDF...');

    try {
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js');
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.4/dist/jspdf.plugin.autotable.min.js');

      const { jsPDF } = window.jspdf || {};
      if (!jsPDF) throw new Error('jsPDF tidak tersedia');

      const snap = act.after_data || {};
      const before = act.before_data || {};
      const liveProd = findProductAcrossState(act.target_id || snap.productId || before.productId, act.month_id);
      const store = state.storeName || 'Stokar';
      const prodName = String(snap.name || liveProd?.name || act.title.replace(/^Barang Laku:\s*/i, '') || 'Produk').trim();
      const category = String(snap.category || liveProd?.category || 'Umum').trim();
      const qty = Math.max(1, Math.abs(Number(act.qty_delta) || 1));
      const totalAmount = Math.max(0, Math.round(Number(
        snap.deltaOmzet !== undefined ? snap.deltaOmzet : (act.amount_delta || 0)
      ) || 0));
      const unitPrice = Math.max(0, Math.round(Number(
        snap.snapUnitJual ?? snap.jual ?? before.jual ?? (totalAmount / qty)
      ) || 0));
      const subtotal = totalAmount > 0 ? totalAmount : (qty * unitPrice);
      const normalUnitPrice = Math.max(0, Math.round(Number(snap.normalUnitJual ?? snap.jual ?? before.jual ?? unitPrice) || 0));
      const isCustomPrice = Boolean(snap.isCustomPrice && normalUnitPrice !== unitPrice);
      const discountTotal = isCustomPrice && normalUnitPrice > unitPrice ? (normalUnitPrice - unitPrice) * qty : 0;
      const roleTag = act.actor_role === 'staff' ? 'Staf' : 'Pemilik';
      const actorLabel = act.actor_name || act.actor_email || roleTag;
      const dateSlug = String(act.tx_date || todayISO()).replace(/-/g, '');
      const idCode = String(act.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase() || '000001';
      const invoiceNo = `INV-${dateSlug}-${idCode}`;
      const issuedAt = formatDateTimeShortID(act.created_at || new Date().toISOString());

      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a5' });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const margin = 12;
      const contentW = pageW - margin * 2;

      // Header Banner (Dark Obsidian + Lime Strip)
      doc.setFillColor(10, 11, 14);
      doc.roundedRect(margin, 12, contentW, 25, 3.5, 3.5, 'F');
      doc.setFillColor(221, 247, 89);
      doc.roundedRect(margin, 12, 3.2, 25, 1.4, 1.4, 'F');

      doc.setTextColor(221, 247, 89);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.text('INVOICE PENJUALAN', margin + 7, 19);

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(13.5);
      doc.text(store, margin + 7, 26.5);

      doc.setTextColor(180, 185, 198);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.text(`No. ${invoiceNo}`, margin + 7, 32.5);

      doc.setTextColor(146, 246, 91);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.text('LUNAS', pageW - margin - 6, 21.5, { align: 'right' });

      // Metadata Box
      let y = 43;
      doc.setFillColor(246, 247, 250);
      doc.roundedRect(margin, y, contentW, 19, 3, 3, 'F');

      doc.setTextColor(110, 116, 130);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.text('Tanggal Transaksi', margin + 4.5, y + 6);
      doc.text('Dicatat Oleh', margin + contentW * 0.52, y + 6);

      doc.setTextColor(16, 18, 24);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.text(issuedAt, margin + 4.5, y + 11.5);
      doc.text(`${roleTag} (${actorLabel})`, margin + contentW * 0.52, y + 11.5, { maxWidth: contentW * 0.44 });

      doc.setTextColor(110, 116, 130);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.text(`Kategori: ${category}`, margin + 4.5, y + 16.5);

      // Item Table
      y += 25;
      const bodyRows = [[
        '1',
        isCustomPrice ? `${prodName}\n(Harga Khusus, normal ${formatRp(normalUnitPrice)})` : prodName,
        `${qty} pcs`,
        formatRp(unitPrice),
        formatRp(subtotal)
      ]];

      doc.autoTable({
        startY: y,
        margin: { left: margin, right: margin },
        head: [['No', 'Produk', 'Qty', 'Harga', 'Subtotal']],
        body: bodyRows,
        theme: 'grid',
        styles: {
          font: 'helvetica',
          fontSize: 8.2,
          cellPadding: 3,
          textColor: [20, 22, 28],
          lineColor: [224, 228, 236],
          lineWidth: 0.2
        },
        headStyles: {
          fillColor: [18, 18, 22],
          textColor: [255, 255, 255],
          fontStyle: 'bold'
        },
        columnStyles: {
          0: { halign: 'center', cellWidth: 9 },
          1: { fontStyle: 'bold' },
          2: { halign: 'center', cellWidth: 16 },
          3: { halign: 'right', cellWidth: 25 },
          4: { halign: 'right', cellWidth: 27, fontStyle: 'bold' }
        }
      });

      // Summary Rows
      let sy = (doc.lastAutoTable?.finalY || y + 20) + 7;
      const sumRows = [];
      if (isCustomPrice && discountTotal > 0) {
        sumRows.push(['Harga Normal', formatRp(normalUnitPrice * qty)]);
        sumRows.push(['Diskon / Harga Khusus', `-${formatRp(discountTotal)}`]);
      } else {
        sumRows.push(['Subtotal', formatRp(subtotal)]);
      }
      sumRows.push(['TOTAL BAYAR', formatRp(subtotal)]);

      doc.autoTable({
        startY: sy,
        margin: { left: margin, right: margin },
        body: sumRows,
        theme: 'grid',
        styles: {
          font: 'helvetica',
          fontSize: 8.6,
          cellPadding: 3,
          textColor: [20, 22, 28],
          lineColor: [224, 228, 236],
          lineWidth: 0.2
        },
        columnStyles: {
          0: { cellWidth: contentW * 0.6 },
          1: { halign: 'right', fontStyle: 'bold' }
        },
        didParseCell: (data) => {
          if (data.row.index === sumRows.length - 1) {
            data.cell.styles.fillColor = [221, 247, 89];
            data.cell.styles.textColor = [10, 11, 14];
            data.cell.styles.fontStyle = 'bold';
            data.cell.styles.fontSize = 9.8;
          }
        }
      });

      // Thank you note + footer
      const fy = (doc.lastAutoTable?.finalY || sy + 20) + 12;
      doc.setTextColor(80, 86, 98);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.2);
      doc.text('Terima kasih atas pembelian Anda.', pageW / 2, Math.min(fy, pageH - 22), { align: 'center' });

      doc.setTextColor(135, 142, 156);
      doc.setFontSize(7.2);
      doc.text(`Stokar (Catat & Profit) | ${store} | ${invoiceNo}`, pageW / 2, pageH - 10, { align: 'center' });

      doc.save(`Invoice_${safeFileSlug(store)}_${dateSlug}_${idCode}.pdf`);
      showToast('Invoice PDF berhasil diunduh.');
    } catch (err) {
      console.error(err);
      showToast('Gagal membuat invoice PDF: ' + (err.message || 'Periksa koneksi internet Anda.'));
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  // ================= AUTH ACTIONS =================
  async function handleGoogleLogin() {
    if (!sb) {
      setAuthNotice('Konfigurasi Supabase belum diisi di config.js.');
      return;
    }
    setAuthNotice('');
    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: `${window.location.origin}/`,
        queryParams: { prompt: 'select_account' }
      }
    });
    if (error) setAuthNotice('Gagal login Google: ' + error.message);
  }

  async function handleEmailAuth(e) {
    e.preventDefault();
    if (!sb) {
      setAuthNotice('Konfigurasi Supabase belum diisi di config.js.');
      return;
    }
    const email = $('#authEmail').value.trim();
    const password = $('#authPassword').value;
    if (!email || !password) return;

    const btn = $('#btnEmailSubmit');
    btn.disabled = true;
    setAuthNotice('');

    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      currentUser = data.user;
      await loadCloudWorkspace();
    } catch (err) {
      setAuthNotice(err.message || 'Gagal autentikasi. Periksa email & kata sandi Anda.');
    } finally {
      btn.disabled = false;
    }
  }

  function requestLogout() {
    closeModal('accountModal');
    closeModal('settingsModal');
    $('#logoutEmailPreview').textContent = currentUser?.email || 'Anda';
    openModal('confirmLogoutModal');
    setTimeout(() => $('#btnConfirmLogoutOk').focus(), 30);
  }

  async function handleLogout() {
    closeModal('confirmLogoutModal');
    closeModal('accountModal');
    closeModal('settingsModal');
    unsubscribeSharedRealtime();
    flushPendingSoldUpdates();
    clearWorkspaceCache();
    if (sb) {
      await sb.auth.signOut({ scope: 'local' });
    }
    currentUser = null;
    userMemberships = [];
    pendingInvites = [];
    activeTenant = null;
    state = null;
    showScreen('authScreen');
  }

  // ================= INTERACTIVE STEP-BY-STEP GUIDE TOUR =================
  const TOUR_STEPS = [
    {
      tab: 'dashboard',
      selector: '#btnOpenAddProductHero',
      title: '1. Tambah Produk Pertama Anda',
      desc: 'Klik tombol Tambah Produk ini untuk memasukkan nama barang, kategori, harga modal, harga jual, dan stok awal Anda.'
    },
    {
      tab: 'dashboard',
      selector: '.kpi-grid-featured',
      title: '2. Ringkasan Omzet, Stok, Laba & Modal',
      desc: 'Keempat kartu ini otomatis menghitung Omzet, Sisa Stok, Laba Bersih, dan Modal secara langsung setiap ada penjualan.'
    },
    {
      tab: 'dashboard',
      selector: '#dashboardSearch',
      title: '3. Cari Produk & Catat Penjualan',
      desc: 'Ketik nama produk di sini, lalu ketuk tombol + saat barang terjual. Setiap perubahan dilengkapi verifikasi ringan agar data tetap aman.'
    },
    {
      tab: 'dashboard',
      selector: () => (window.innerWidth <= 780 ? '.bottom-nav' : '.sidebar-nav'),
      title: '4. Navigasi Menu Utama',
      desc: 'Gunakan menu ini untuk berpindah cepat antara Beranda, Transaksi, Produk, dan Rekap.'
    },
    {
      tab: 'cashflow',
      selector: '#btnAddCash',
      title: '5. Kelola Transaksi Harian',
      desc: 'Di tab Transaksi, penjualan dan Modal masuk otomatis. Klik Catat Transaksi untuk mencatat pemasukan lain atau pengeluaran operasional seperti plastik dan ongkir.'
    },
    {
      tab: 'recap',
      selector: () => (isOwnerRole() ? '#tab-recap .action-row' : '#monthlyChart'),
      title: '6. Rekap, Unduh Laporan & Tutup Buku',
      desc: 'Di tab Rekap, pantau grafik tren bulanan dan produk terlaris, klik Unduh Laporan untuk memilih Excel atau PDF, serta klik Bulan Baru saat pergantian bulan.'
    },
    {
      tab: 'dashboard',
      selector: '#btnAccountMenu',
      title: '7. Pengaturan Usaha, Akun & Tutorial',
      desc: 'Klik ikon ini kapan saja untuk mengganti nama usaha, mengelola User, menginstal aplikasi di HP, atau mengulang Tutorial ini.'
    }
  ];

  function hasCompletedTour() {
    if (!currentUser) return true;
    try {
      return localStorage.getItem(TOUR_KEY_PREFIX + currentUser.id) === '1';
    } catch {
      return false;
    }
  }

  function markTourCompleted() {
    if (!currentUser) return;
    try {
      localStorage.setItem(TOUR_KEY_PREFIX + currentUser.id, '1');
    } catch { /* ignore */ }
  }

  function maybeStartFirstTimeTour() {
    if (!currentUser || !state || tourActive || hasCompletedTour()) return;
    setTimeout(() => startInteractiveTour(false), 320);
  }

  function startInteractiveTour(force = false) {
    if (!state) return;
    if (!force && hasCompletedTour()) return;
    tourActive = true;
    tourStepIdx = 0;
    document.body.classList.add('tour-active');
    $('#tourOverlay').classList.remove('hidden');
    positionTourStep();
  }

  function endInteractiveTour(triggerInstallSuggestion = false) {
    tourActive = false;
    document.body.classList.remove('tour-active');
    $('#tourOverlay').classList.add('hidden');
    markTourCompleted();
    if (activeTab !== 'dashboard' && state) switchTab('dashboard');
    if (triggerInstallSuggestion) maybeSuggestInstallPwa();
  }

  function getTourTargetEl(step) {
    const sel = typeof step.selector === 'function' ? step.selector() : step.selector;
    return sel ? document.querySelector(sel) : null;
  }

  function positionTourStep() {
    if (!tourActive) return;
    const step = TOUR_STEPS[tourStepIdx];
    if (!step) { endInteractiveTour(); return; }

    // Automatically switch to the step's tab (supports Arus Kas & Rekap Bulanan on desktop + mobile)
    if (step.tab && activeTab !== step.tab) {
      switchTab(step.tab);
      requestAnimationFrame(() => requestAnimationFrame(renderTourHighlight));
      return;
    }
    renderTourHighlight();
  }

  function renderTourHighlight() {
    if (!tourActive) return;
    const step = TOUR_STEPS[tourStepIdx];
    if (!step) { endInteractiveTour(); return; }

    const target = getTourTargetEl(step);
    const spotlight = $('#tourSpotlight');
    const hand = $('#tourHand');
    const card = $('#tourCard');

    $('#tourStepPill').textContent = `Tutorial ${tourStepIdx + 1} / ${TOUR_STEPS.length}`;
    $('#tourTitle').textContent = step.title;
    $('#tourDesc').textContent = step.desc;
    $('#btnTourPrev').classList.toggle('hidden', tourStepIdx === 0);
    $('#btnTourNext').textContent = tourStepIdx === TOUR_STEPS.length - 1 ? 'Mulai Pakai!' : 'Lanjut';

    if (!target) {
      spotlight.style.cssText = 'top:50%;left:50%;width:0;height:0;opacity:0;';
      hand.classList.add('hidden');
      card.style.top = '50%';
      card.style.left = '50%';
      card.style.transform = 'translate(-50%, -50%)';
      return;
    }

    const isMobile = window.innerWidth <= 780;
    const isBottomNav = target.classList.contains('bottom-nav');

    if (!isBottomNav) {
      target.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
    }

    const rect = target.getBoundingClientRect();
    const pad = isMobile ? 6 : 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const sLeft = Math.max(4, Math.round(rect.left - pad));
    const sTop = Math.max(4, Math.round(rect.top - pad));
    const sRight = Math.min(vw - 4, Math.round(rect.right + pad));
    const sBottom = Math.min(vh - 4, Math.round(rect.bottom + pad));
    const sW = Math.max(0, sRight - sLeft);
    const sH = Math.max(0, sBottom - sTop);

    const targetRadius = parseFloat(window.getComputedStyle(target).borderRadius) || 14;
    const spotRadius = Math.min(24, Math.max(14, Math.round(targetRadius + pad * 0.6)));

    spotlight.style.opacity = '1';
    spotlight.style.top = `${sTop}px`;
    spotlight.style.left = `${sLeft}px`;
    spotlight.style.width = `${sW}px`;
    spotlight.style.height = `${sH}px`;
    spotlight.style.borderRadius = `${spotRadius}px`;

    // Position animated pointing hand neatly on desktop & mobile screens
    hand.classList.remove('hidden');
    const handX = Math.min(vw - 44, Math.max(12, rect.left + Math.min(rect.width * 0.75, rect.width - 14)));
    const handY = isBottomNav
      ? Math.max(12, rect.top - 16)
      : Math.min(vh - 44, Math.max(12, rect.top + Math.min(rect.height * 0.65, rect.height - 4)));
    hand.style.left = `${handX}px`;
    hand.style.top = `${handY}px`;

    // Measure card after text update, clamp cleanly inside mobile & desktop safe bounds
    card.style.transform = 'none';
    const cardRect = card.getBoundingClientRect();
    const cardW = cardRect.width || Math.min(340, vw - 24);
    const cardH = cardRect.height || 170;
    const bottomSafe = isMobile && !isBottomNav ? vh - 80 : vh - 14;

    let cardLeft = rect.left + rect.width / 2 - cardW / 2;
    cardLeft = Math.max(12, Math.min(vw - cardW - 12, cardLeft));

    let cardTop;
    if (isBottomNav) {
      cardTop = Math.max(12, sTop - cardH - 18);
    } else {
      cardTop = sTop + sH + 14;
      if (cardTop + cardH > bottomSafe) {
        cardTop = sTop - cardH - 14;
      }
      if (cardTop < 12) {
        cardTop = Math.max(12, Math.min(bottomSafe - cardH, (vh - cardH) / 2));
      }
    }

    card.style.left = `${cardLeft}px`;
    card.style.top = `${cardTop}px`;
  }

  // ================= EVENT BINDINGS =================
  function bindEvents() {
    $$('.nav-btn, .bnav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.addEventListener('click', (e) => {
      if (Date.now() < dragSuppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!e.target.closest('#exportMenuWrap')) closeExportMenu();
      if (!e.target.closest('#storeSwitcherWrap')) closeStoreDropdown();
      if (!e.target.closest('#notifMenuWrap')) closeNotifPopover();

      const dismissNotifBtn = e.target.closest('[data-dismiss-notif]');
      if (dismissNotifBtn) {
        e.stopPropagation();
        dismissNotification(dismissNotifBtn.dataset.dismissNotif);
        return;
      }

      const dashCatBtn = e.target.closest('[data-dash-cat]');
      if (dashCatBtn) {
        dashboardCategory = dashCatBtn.dataset.dashCat || 'all';
        renderDashboard();
        return;
      }

      const pickCatSuggest = e.target.closest('[data-pick-cat-suggest]');
      if (pickCatSuggest) {
        const inp = $('#prodCategory');
        if (inp) {
          inp.value = pickCatSuggest.dataset.pickCatSuggest;
          renderProductCategorySuggestions();
        }
        return;
      }

      const lockedProd = e.target.closest('[data-locked-prod]');
      if (lockedProd && !e.target.closest('[data-del]')) {
        openUpgradeModal('Paket berada di Free: hanya 10 produk terakhir diakses yang dapat diakses. Upgrade ke Pro untuk membuka kembali seluruh produk Anda.');
        return;
      }

      const switchStoreBtn = e.target.closest('[data-switch-store]');
      if (switchStoreBtn) { switchStore(switchStoreBtn.dataset.switchStore); return; }

      const ownerDelStoreBtn = e.target.closest('[data-owner-del-store]');
      if (ownerDelStoreBtn) { openOwnerDeleteStoreModal(ownerDelStoreBtn.dataset.ownerDelStore, false); return; }

      const acceptInvBtn = e.target.closest('[data-accept-invite]');
      if (acceptInvBtn) { respondToInvite(acceptInvBtn.dataset.acceptInvite, true); return; }

      const declineInvBtn = e.target.closest('[data-decline-invite]');
      if (declineInvBtn) { respondToInvite(declineInvBtn.dataset.declineInvite, false); return; }

      if (e.target.closest('[data-create-store]')) { requestOpenCreateStore(); return; }
      if (e.target.closest('[data-open-settings]')) { openSettingsModal(); return; }

      const goto = e.target.closest('[data-goto]');
      if (goto) { closeNotifPopover(); switchTab(goto.dataset.goto); return; }

      if (e.target.closest('[data-open-upgrade]')) { closeNotifPopover(); openUpgradeModal(); return; }

      const startCal = e.target.closest('[data-start-cal-month]');
      if (startCal) { closeNotifPopover(); openNewMonthModal(startCal.dataset.startCalMonth); return; }

      if (e.target.closest('[data-filter-low]')) {
        closeNotifPopover();
        $('#statusFilter').value = 'low';
        switchTab('stock');
        return;
      }

      const confirmQtyBtn = e.target.closest('[data-confirm-qty]');
      if (confirmQtyBtn && pendingStepConfirm) {
        pendingStepConfirm.qty = Number(confirmQtyBtn.dataset.confirmQty) || 1;
        updateStepConfirmUI();
        return;
      }

      const toggleCustomPriceBtn = e.target.closest('[data-toggle-custom-price]');
      if (toggleCustomPriceBtn && pendingStepConfirm) {
        const md = getActiveMonthData();
        const p = md ? md.products.find((item) => item.id === pendingStepConfirm.productId) : null;
        const defaultJual = Math.max(0, Number(p?.jual) || 0);
        pendingStepConfirm.useCustomPrice = !pendingStepConfirm.useCustomPrice;
        if (!pendingStepConfirm.useCustomPrice) {
          pendingStepConfirm.customUnitJual = defaultJual;
          const inp = $('#confirmCustomPriceInput');
          if (inp) inp.value = formatRpInputValue(defaultJual, true);
        }
        updateStepConfirmUI();
        if (pendingStepConfirm.useCustomPrice) {
          setTimeout(() => {
            const inp = $('#confirmCustomPriceInput');
            if (inp) { inp.focus(); inp.select(); }
          }, 25);
        }
        return;
      }

      const restockPresetBtn = e.target.closest('[data-restock-preset]');
      if (restockPresetBtn) {
        $('#restockQty').value = restockPresetBtn.dataset.restockPreset;
        updateRestockPreview();
        return;
      }

      const restockBtn = e.target.closest('[data-restock]');
      if (restockBtn) { openRestockModal(restockBtn.dataset.restock); return; }

      const stepBtn = e.target.closest('[data-step]');
      if (stepBtn) { requestAdjustSold(stepBtn.dataset.id, Number(stepBtn.dataset.step)); return; }

      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        const p = getActiveMonthData().products.find((item) => item.id === editBtn.dataset.edit);
        if (p) openProductModal(p);
        return;
      }

      const delBtn = e.target.closest('[data-del]');
      if (delBtn) { deleteProduct(delBtn.dataset.del); return; }

      const editTx = e.target.closest('[data-edit-tx]');
      if (editTx) {
        const tx = (getActiveMonthData().cashflows || []).find((t) => t.id === editTx.dataset.editTx);
        if (tx) openCashModal(tx);
        return;
      }

      const delTx = e.target.closest('[data-del-tx]');
      if (delTx) { requestDeleteCashflow(delTx.dataset.delTx); return; }

      const invAct = e.target.closest('[data-download-invoice]');
      if (invAct) { exportSaleInvoice(invAct.dataset.downloadInvoice, invAct); return; }

      const cancelAct = e.target.closest('[data-cancel-activity]');
      if (cancelAct) { requestCancelActivity(cancelAct.dataset.cancelActivity); return; }

      const restoreAct = e.target.closest('[data-restore-activity]');
      if (restoreAct) { requestRestoreActivity(restoreAct.dataset.restoreActivity); return; }

      const hardDelAct = e.target.closest('[data-hard-delete-activity]');
      if (hardDelAct) { openOwnerDeleteActivityModal(hardDelAct.dataset.hardDeleteActivity); return; }

      const actPageBtn = e.target.closest('[data-act-page]');
      if (actPageBtn && !actPageBtn.disabled) {
        const nextP = parseInt(actPageBtn.dataset.actPage, 10);
        if (!Number.isNaN(nextP) && nextP >= 1) {
          activityPage = nextP;
          renderCashflow();
        }
        return;
      }

      const pickDate = e.target.closest('[data-pick-date]');
      if (pickDate) {
        recapDate = pickDate.dataset.pickDate;
        recapMode = 'daily';
        renderRecap();
        return;
      }

      const pickMonth = e.target.closest('[data-pick-month]');
      if (pickMonth) {
        state.activeMonth = pickMonth.dataset.pickMonth;
        activityPage = 1;
        if (recapMode === 'yearly') recapMode = 'monthly';
        renderAll(true);
        return;
      }

      const pickNewMonth = e.target.closest('[data-pick-new-month]');
      if (pickNewMonth) {
        newMonthPickerSelected = pickNewMonth.dataset.pickNewMonth;
        renderNewMonthCalendar();
        return;
      }

      const removeStaff = e.target.closest('[data-remove-staff]');
      if (removeStaff) {
        const uidToRemove = removeStaff.dataset.removeStaff;
        pendingStepConfirm = null;
        pendingCustomConfirm = () => {
          sb.rpc('tenant_remove_staff', { p_tenant_id: activeTenant.id, p_user_id: uidToRemove })
            .then(({ error }) => {
              if (error) showToast('Gagal menghapus user: ' + error.message);
              else { showToast('User dihapus.'); loadTenantMembers(); }
            });
        };
        $('#confirmStepTitle').textContent = 'Hapus Akses User?';
        $('#confirmStepBody').innerHTML = `<p class="muted-text" style="margin:0;line-height:1.5">User ini tidak akan lagi memiliki akses untuk mengelola usaha Anda.</p>`;
        const okBtn = $('#btnConfirmStepOk');
        okBtn.textContent = 'Ya, Hapus';
        okBtn.className = 'btn-danger-solid';
        openModal('confirmStepModal');
        setTimeout(() => okBtn.focus(), 30);
        return;
      }

      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) { closeModal(closeBtn.dataset.closeModal); return; }

      if (e.target.classList.contains('modal-backdrop')) {
        if (e.target.id === 'deleteMonthModal') stopDeleteMonthCountdown();
        e.target.classList.add('hidden');
      }
    });

    // Store switcher & create store
    $('#btnStoreDropdown').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleStoreDropdown();
    });
    $('#btnOpenCreateStoreFromAcc').addEventListener('click', requestOpenCreateStore);
    $('#createStoreForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('#newStoreNameInput').value.trim();
      if (!name) return;
      bootstrapNewTenant(name, true);
    });

    // High-security owner delete store (Google Credentials / Password re-auth)
    $('#btnOwnerDeleteStore').addEventListener('click', () => {
      if (activeTenant) openOwnerDeleteStoreModal(activeTenant.id, false);
    });
    $('#btnVerifyGoogleDelete').addEventListener('click', startGoogleReauthForDelete);
    $('#btnVerifyPasswordDelete').addEventListener('click', verifyPasswordForDelete);
    $('#ownerDelConfirmName').addEventListener('input', updateOwnerDeleteModalUI);
    $('#ownerDeleteStoreForm').addEventListener('submit', executeOwnerDeleteStore);

    // Theme (inside Profile) & Sidebar toggle
    $('#btnThemeProfile').addEventListener('click', toggleTheme);
    $('#btnToggleSidebar').addEventListener('click', toggleSidebar);

    // First-time 3-Slide Mockup Intro
    $('#btnIntroPrev').addEventListener('click', () => setIntroSlide(introSlideIdx - 1));
    $('#btnIntroNext').addEventListener('click', () => setIntroSlide(introSlideIdx + 1));
    $('#btnIntroStart').addEventListener('click', finishIntroToAuth);
    $$('[data-intro-dot]').forEach((btn) => {
      btn.addEventListener('click', () => setIntroSlide(Number(btn.dataset.introDot) || 0));
    });
    const introStage = $('#introStage');
    introStage.addEventListener('touchstart', (e) => {
      if (e.changedTouches && e.changedTouches[0]) {
        introTouchStartX = e.changedTouches[0].clientX;
      }
    }, { passive: true });
    introStage.addEventListener('touchend', (e) => {
      if (!e.changedTouches || !e.changedTouches[0]) return;
      const dx = e.changedTouches[0].clientX - introTouchStartX;
      if (Math.abs(dx) > 38) {
        setIntroSlide(dx < 0 ? introSlideIdx + 1 : introSlideIdx - 1);
      }
    }, { passive: true });

    // Auth & Onboarding (Capitalize Each Word on Selamat Datang inputs)
    $('#btnGoogleLogin').addEventListener('click', handleGoogleLogin);
    $('#emailAuthForm').addEventListener('submit', handleEmailAuth);
    $('#onboardUserName').addEventListener('input', (e) => applyLiveTitleCaseInput(e.target));
    $('#onboardStoreName').addEventListener('input', (e) => applyLiveTitleCaseInput(e.target));
    $('#onboardingForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const ownerName = capitalizeEachWord(($('#onboardUserName')?.value || '').trim());
      const storeName = capitalizeEachWord(($('#onboardStoreName')?.value || '').trim());
      if (!ownerName || !storeName) return;
      bootstrapNewTenant(storeName, false, ownerName);
    });
    $('#btnInviteLogout').addEventListener('click', requestLogout);
    $('#btnInviteOpenPersonal').addEventListener('click', () => {
      prepareOnboardingScreen();
    });

    // Account & Pengaturan modal
    $('#btnAccountMenu').addEventListener('click', openAccountModal);
    $('#btnOpenSettingsModal').addEventListener('click', openSettingsModal);
    $('#btnBackToAccount').addEventListener('click', openAccountModal);
    $('#storeSettingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      renameStore($('#settingStoreName').value);
    });
    $('#btnReplayTourFromAcc').addEventListener('click', () => {
      closeModal('accountModal');
      closeModal('settingsModal');
      startInteractiveTour(true);
    });
    $('#btnInstallPwaFromAcc').addEventListener('click', () => {
      closeModal('accountModal');
      closeModal('settingsModal');
      openInstallPwaModal(false);
    });
    $('#btnConfirmInstallPwa').addEventListener('click', triggerNativePwaInstall);

    // Interactive Tour Controls
    $('#btnTourSkip').addEventListener('click', () => endInteractiveTour(true));
    $('#btnTourPrev').addEventListener('click', () => {
      if (tourStepIdx > 0) { tourStepIdx--; positionTourStep(); }
    });
    $('#btnTourNext').addEventListener('click', () => {
      if (tourStepIdx < TOUR_STEPS.length - 1) {
        tourStepIdx++;
        positionTourStep();
      } else {
        endInteractiveTour(true);
      }
    });
    window.addEventListener('resize', debounce(() => {
      refitSmartNumbers();
      if (tourActive) renderTourHighlight();
    }, 80));
    window.addEventListener('orientationchange', () => {
      setTimeout(() => {
        refitSmartNumbers();
        if (tourActive) renderTourHighlight();
      }, 140);
    });
    $('#btnLogout').addEventListener('click', requestLogout);
    $('#btnConfirmLogoutOk').addEventListener('click', handleLogout);

    // Notification Bell, Upgrade ke Pro, Expired Helpdesk & Multi-User events
    $('#btnNotifTop').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleNotifPopover();
    });
    $('#btnUpgradeTop').addEventListener('click', () => openUpgradeModal());
    $('#btnUpgradeFromStaff').addEventListener('click', () => {
      closeModal('accountModal');
      closeModal('settingsModal');
      openUpgradeModal('Multi user hingga 3 user (1 pemilik + 2 pengelola) tersedia di Paket Pro.');
    });
    $('#btnExpiredHelpdesk').addEventListener('click', proceedExpiredHelpdesk);
    $('#btnExpiredLogout').addEventListener('click', requestLogout);
    $('#btnProceedUpgrade').addEventListener('click', proceedUpgradeRequest);
    $('#btnCheckProStatus').addEventListener('click', () => checkProActivationStatus(false));
    $('#btnUpgradeWaHelp').addEventListener('click', openUpgradeWhatsApp);
    $('#btnCopyUpgradeEmail').addEventListener('click', () => {
      const email = currentUser?.email || '';
      if (!email) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(email).then(() => showToast('Email akun disalin!')).catch(() => showToast(email));
      } else {
        showToast(email);
      }
    });

    $('#addStaffForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('#staffEmailInput').value.trim();
      if (!email) return;
      const btn = $('#btnAddStaffSubmit');
      btn.disabled = true;
      const { error } = await sb.rpc('tenant_add_staff', { p_tenant_id: activeTenant.id, p_email: email });
      btn.disabled = false;
      if (error) {
        showToast(error.message);
        return;
      }
      $('#staffEmailInput').value = '';
      showToast('Undangan dikirim! Menunggu konfirmasi dari akun user.');
      await loadTenantMembers();
    });

    // Month dropdown
    $('#monthSelect').addEventListener('change', (e) => {
      state.activeMonth = e.target.value;
      activityPage = 1;
      renderAll();
    });

    // Search & Filters (debounced for silky mobile typing)
    $('#dashboardSearch').addEventListener('input', debounce(renderDashboard, 90));
    $('#stockSearch').addEventListener('input', debounce(renderStock, 90));
    $('#categoryFilter').addEventListener('change', renderStock);
    $('#statusFilter').addEventListener('change', renderStock);

    // Flush any pending optimistic sales updates & keep shared store synced across Owner & Staff
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSoldUpdates();
      } else if (activeTenant) {
        if (awaitingPaymentRefresh) setTimeout(() => checkProActivationStatus(true), 600);
        refreshSharedStoreData(false);
      }
    });
    window.addEventListener('focus', () => {
      if (activeTenant) {
        if (awaitingPaymentRefresh) setTimeout(() => checkProActivationStatus(true), 600);
        refreshSharedStoreData(false);
      }
    });
    window.addEventListener('pagehide', flushPendingSoldUpdates);

    $$('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        stockViewMode = btn.dataset.view;
        $$('[data-view]').forEach((b) => b.classList.toggle('active', b === btn));
        renderStock();
      });
    });

    $$('[data-cffilter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        cashFilter = btn.dataset.cffilter;
        activityPage = 1;
        $$('[data-cffilter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderCashflow();
      });
    });

    $$('[data-recap-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        recapMode = btn.dataset.recapMode || 'monthly';
        renderRecap();
      });
    });

    $('#recapDateInput').addEventListener('change', (e) => {
      if (e.target.value) {
        recapDate = e.target.value;
        renderRecap();
      }
    });

    $('#recapYearSelect').addEventListener('change', (e) => {
      if (e.target.value) {
        recapYear = e.target.value;
        renderRecap();
      }
    });

    // Confirm lightweight + / - sold change OR custom confirmation (Tandai Sudah Setor, Hapus Produk/Transaksi/User)
    $('#confirmStepBody').addEventListener('input', (e) => {
      if (!e.target || !pendingStepConfirm) return;
      if (e.target.id === 'confirmQtyInput') {
        const val = parseInt(e.target.value, 10);
        if (!Number.isNaN(val) && val >= 1) {
          pendingStepConfirm.qty = Math.min(val, pendingStepConfirm.maxQty);
          updateStepConfirmUI();
        }
      } else if (e.target.id === 'confirmCustomPriceInput') {
        formatLiveRupiahInput(e.target);
        pendingStepConfirm.customUnitJual = parseRpInput(e.target.value);
        updateStepConfirmUI();
      }
    });

    $('#confirmStepBody').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && pendingStepConfirm && (e.target?.id === 'confirmQtyInput' || e.target?.id === 'confirmCustomPriceInput')) {
        e.preventDefault();
        $('#btnConfirmStepOk')?.click();
      }
    });

    $('#btnConfirmStepOk').addEventListener('click', () => {
      if (pendingCustomConfirm) {
        const fn = pendingCustomConfirm;
        pendingCustomConfirm = null;
        closeModal('confirmStepModal');
        fn();
        return;
      }
      if (!pendingStepConfirm) return;
      const { productId, direction, qty, useCustomPrice, customUnitJual } = pendingStepConfirm;
      pendingStepConfirm = null;
      closeModal('confirmStepModal');
      adjustSold(productId, direction * qty, useCustomPrice ? customUnitJual : null);
    });

    // Live Rupiah thousands formatting on all currency fields
    $$('[data-rp-input]').forEach((el) => {
      el.addEventListener('input', () => {
        formatLiveRupiahInput(el);
        if (el.id === 'prodStor' || el.id === 'prodJual') updateMarginPreview();
      });
    });

    // Product form
    $('#btnAddProduct').addEventListener('click', () => openProductModal(null));
    $('#btnOpenAddProductHero').addEventListener('click', () => openProductModal(null));
    $('#prodCategory').addEventListener('input', renderProductCategorySuggestions);
    $('#productForm').addEventListener('submit', (e) => {
      e.preventDefault();
      saveProductFromForm();
    });

    // Restock form
    $('#restockQty').addEventListener('input', updateRestockPreview);
    $('#restockForm').addEventListener('submit', (e) => {
      e.preventDefault();
      saveRestockFromForm();
    });

    // Cashflow form
    $('#btnAddCash').addEventListener('click', () => openCashModal(null));
    $('#cashForm').addEventListener('submit', (e) => {
      e.preventDefault();
      saveCashflowFromForm();
    });

    // Drag & Drop Engine + Full Product Name Hold/Hover Preview
    initFullNamePreviewEngine();
    initDragAndDropEngine();

    // Offline / Online live indicator
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);

    // New Month & Strict Delete Month
    $('#btnStartNewMonth').addEventListener('click', () => openNewMonthModal());
    $('#btnNewMonthPrevYear').addEventListener('click', () => {
      if (newMonthPickerYear > 2020) {
        newMonthPickerYear -= 1;
        renderNewMonthCalendar();
      }
    });
    $('#btnNewMonthNextYear').addEventListener('click', () => {
      if (newMonthPickerYear < 2040) {
        newMonthPickerYear += 1;
        renderNewMonthCalendar();
      }
    });
    $('#btnDeleteMonth').addEventListener('click', openDeleteMonthModal);
    $('#delMonthSelect').addEventListener('change', () => refreshDeleteMonthModalUI(true));
    $('#delMonthAckCheck').addEventListener('change', evaluateDeleteMonthReady);
    $('#delMonthConfirmInput').addEventListener('input', evaluateDeleteMonthReady);
    $('#deleteMonthForm').addEventListener('submit', executeDeleteMonth);
    $('#delActAckCheck').addEventListener('change', evaluateDeleteActivityReady);
    $('#delActConfirmInput').addEventListener('input', evaluateDeleteActivityReady);
    $('#deleteActivityForm').addEventListener('submit', executeOwnerPermanentDeleteActivity);
    $('#newMonthForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const key = $('#newMonthInput').value;
      if (key) createNewMonth(key, $('#carryOverStock').checked);
    });

    // Export
    $('#btnDownloadReport').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleExportMenu();
    });
    $('#btnExportCsv').addEventListener('click', exportExcel);
    $('#btnPrintRecap').addEventListener('click', exportPDF);

    document.addEventListener('keydown', (e) => {
      if (!$('#introScreen').classList.contains('hidden')) {
        if (e.key === 'ArrowRight') setIntroSlide(introSlideIdx + 1);
        else if (e.key === 'ArrowLeft') setIntroSlide(introSlideIdx - 1);
        else if (e.key === 'Enter') finishIntroToAuth();
        return;
      }
      if (tourActive) {
        if (e.key === 'Escape') endInteractiveTour(true);
        else if (e.key === 'ArrowRight' || e.key === 'Enter') {
          e.preventDefault();
          if (tourStepIdx < TOUR_STEPS.length - 1) { tourStepIdx++; positionTourStep(); }
          else endInteractiveTour(true);
        } else if (e.key === 'ArrowLeft' && tourStepIdx > 0) {
          tourStepIdx--;
          positionTourStep();
        }
        return;
      }
      if (e.key === 'Escape') {
        closeNotifPopover();
        closeExportMenu();
        closeStoreDropdown();
        $$('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
      }
    });
  }

  // ================= PWA REGISTRATION =================
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  // ================= BOOTSTRAP =================
  async function init() {
    // Hard safety net: never leave loading spinner stuck forever even on slow/flaky mobile networks
    const safetyTimer = setTimeout(() => {
      if (!$('#loadingOverlay').classList.contains('hidden')) {
        setLoading(false);
        if (!state) showScreen(getEntryScreen());
      }
    }, 10000);

    try {
      applyTheme(localStorage.getItem(THEME_KEY) || 'light');
      applySidebarState(localStorage.getItem(SIDEBAR_KEY) === '1');
      updateOnlineStatus();
      bindEvents();
      initSupabaseClient();

      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => refitSmartNumbers()).catch(() => {});
      }

      if (!sb) {
        clearTimeout(safetyTimer);
        setLoading(false);
        showScreen(getEntryScreen());
        return;
      }

      const { data: { session } } = await sb.auth.getSession();
      if (session && session.user) {
        currentUser = session.user;
        await loadCloudWorkspace();
      } else {
        setLoading(false);
        showScreen(getEntryScreen());
      }

      sb.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_IN' && session && session.user && (!currentUser || currentUser.id !== session.user.id)) {
          currentUser = session.user;
          await loadCloudWorkspace();
        } else if (event === 'SIGNED_OUT') {
          currentUser = null;
          userMemberships = [];
          pendingInvites = [];
          activeTenant = null;
          state = null;
          showScreen('authScreen');
        }
      });
    } catch (err) {
      console.error('init error:', err);
      setLoading(false);
      showScreen('authScreen');
      setAuthNotice('Terjadi kendala saat memuat aplikasi. Silakan muat ulang halaman.');
    } finally {
      clearTimeout(safetyTimer);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
