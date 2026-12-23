/* ==========================================================================
   Stokar (Catat & Profit) | Multitenant SaaS Engine (Supabase)
   Ultra-lightweight Vanilla JS, Optimistic UI, Strict Tenant Isolation
   ========================================================================== */

(() => {
  'use strict';

  const THEME_KEY = 'ystd_stocktracker_theme_v1';
  const SIDEBAR_KEY = 'ystd_sidebar_collapsed_v1';

  const MONTH_NAMES = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];

  // Batas Paket Free vs Pro
  const PLAN_LIMITS = {
    free: { maxProducts: 10, maxMonths: 2, maxUsers: 1, trialDays: 60 },
    pro:  { maxProducts: Infinity, maxMonths: Infinity, maxUsers: 3 }
  };

  // Runtime State
  let sb = null;                  // Supabase client
  let currentUser = null;         // Supabase auth user
  let activeTenant = null;        // { id, name, plan, is_active, plan_expires_at, created_at }
  let activeRole = 'owner';       // 'owner' | 'staff'
  let tenantMembers = [];
  let state = null;               // { storeName, activeMonth, months: { 'YYYY-MM': { id, products, cashflows, storPaid, storPaidAt } } }
  let activeTab = 'dashboard';
  let stockViewMode = 'cards';
  let cashFilter = 'all';
  let isSuperadmin = false;
  let saTenants = [];
  let saUsers = [];
  let saViewMode = 'tenants';     // 'tenants' | 'users'
  let saDetailTenantId = null;
  let toastTimer = null;
  let lastDeletedProduct = null;
  let lastDeletedCashflow = null;
  let pendingStepConfirm = null;
  let pendingCustomConfirm = null;
  let deferredInstallPrompt = null;
  let workspaceLoadInFlight = false;
  let tourActive = false;
  let tourStepIdx = 0;
  const TOUR_KEY_PREFIX = 'ystd_tour_done_v2_';
  const PWA_PROMPTED_PREFIX = 'ystd_pwa_prompted_v1_';
  const MONTH_REMINDER_DISMISS_KEY = 'ystd_month_rem_dismiss_';
  const soldSyncTimers = new Map();
  const pendingSoldUpdates = new Map();
  const CACHE_PREFIX = 'ystd_ws_cache_v1_';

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
        activeTenant,
        activeRole,
        isSuperadmin,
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
    for (const [productId, lakuVal] of entries) {
      clearTimeout(soldSyncTimers.get(productId));
      soldSyncTimers.delete(productId);
      sb.from('products')
        .update({ barang_laku: lakuVal, updated_at: new Date().toISOString() })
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

  function formatRpCompact(num) {
    const n = Math.round(Number(num) || 0);
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    if (abs >= 1_000_000_000) return `${sign}Rp ${(abs / 1_000_000_000).toFixed(1).replace('.0', '')}M`;
    if (abs >= 10_000_000) return `${sign}Rp ${(abs / 1_000_000).toFixed(1).replace('.0', '')}jt`;
    return formatRp(n);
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
    const el = $('#offlineBanner');
    if (!el) return;
    el.classList.toggle('hidden', navigator.onLine !== false);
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
    const cfg = window.YSTD_CONFIG || {};
    if (cfg.SUPABASE_URL && cfg.SUPABASE_PUBLISHABLE_KEY && window.supabase && window.supabase.createClient) {
      sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
      });
    } else {
      sb = null;
    }
  }

  function setLoading(show, text = 'Memuat Stokar...') {
    $('#loadingText').textContent = text;
    $('#loadingOverlay').classList.toggle('hidden', !show);
  }

  function showScreen(screenId) {
    $('#authScreen').classList.toggle('hidden', screenId !== 'authScreen');
    $('#onboardingScreen').classList.toggle('hidden', screenId !== 'onboardingScreen');
    $('#expiredScreen').classList.toggle('hidden', screenId !== 'expiredScreen');
    $('#appShell').classList.toggle('hidden', screenId !== 'appShell');
  }

  function isProPlan() {
    return activeTenant?.plan === 'pro' && !isActiveTenantExpired();
  }

  function getEffectiveExpiryDate() {
    if (!activeTenant) return null;
    if (activeTenant.plan_expires_at) return activeTenant.plan_expires_at;
    if (activeTenant.plan === 'free' && activeTenant.created_at) {
      const d = new Date(activeTenant.created_at);
      if (!isNaN(d.getTime())) {
        d.setDate(d.getDate() + PLAN_LIMITS.free.trialDays);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      }
    }
    return null;
  }

  function getDaysRemaining() {
    const exp = getEffectiveExpiryDate();
    if (!exp) return null;
    const today = new Date(todayISO() + 'T00:00:00');
    const expDate = new Date(exp + 'T00:00:00');
    return Math.ceil((expDate - today) / (1000 * 60 * 60 * 24));
  }

  function isActiveTenantExpired() {
    const days = getDaysRemaining();
    return days !== null && days < 0;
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
    const monthly = cfg.PRICING?.monthly || 19000;
    const yearly = cfg.PRICING?.yearly || 149000;
    $('#priceMonthlyLabel').textContent = `Rp${monthly.toLocaleString('id-ID')}/bulan`;
    $('#priceMonthlyDaily').textContent = 'Rp640/hari';
    $('#priceYearlyLabel').textContent = `Rp${yearly.toLocaleString('id-ID')}/tahun`;
    $('#priceYearlyDaily').textContent = 'Rp410/hari';

    const box = $('#upgradeReasonBox');
    if (reason) {
      box.textContent = reason;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
    openModal('upgradeModal');
  }

  function buildUpgradeMessage() {
    return 'Halo, saya mau upgrade paket saya ke versi Pro. Boleh info detail harga dan cara pembayarannya?';
  }

  function proceedUpgradeRequest() {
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

  function setSyncBadge() {
    // Cloud indicator removed per user preference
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
  async function loadCloudWorkspace() {
    if (workspaceLoadInFlight || !currentUser) return;
    workspaceLoadInFlight = true;

    // Instant warm paint from sessionStorage cache (Stale-While-Revalidate)
    const cached = readWorkspaceCache(currentUser.id);
    let hydratedFromCache = false;
    if (cached && cached.activeTenant && cached.state && !state) {
      activeTenant = cached.activeTenant;
      activeRole = cached.activeRole || 'owner';
      isSuperadmin = Boolean(cached.isSuperadmin);
      state = cached.state;
      updateSuperadminVisibility();
      updatePlanVisibility();
      if (!isActiveTenantExpired()) {
        showScreen('appShell');
        setLoading(false);
        setSyncBadge('syncing', 'Menyinkronkan...');
        renderAll(true);
        hydratedFromCache = true;
      }
    }

    if (!hydratedFromCache) {
      setLoading(true, 'Mengambil data toko Anda...');
    }

    try {
      // 1. Fetch tenant membership & Super Admin check in PARALLEL (saves 1 full round-trip!)
      const [memRes, saRes] = await Promise.all([
        sb.from('tenant_members')
          .select('role, tenant:tenants(id, name, plan, is_active, plan_expires_at, created_at)')
          .eq('user_id', currentUser.id)
          .limit(1),
        sb.rpc('admin_check').then((r) => r, () => ({ data: false, error: true }))
      ]);

      const { data: memberships, error: memErr } = memRes;
      isSuperadmin = Boolean(!saRes.error && saRes.data === true);
      updateSuperadminVisibility();

      if (memErr) {
        setLoading(false);
        showScreen('authScreen');
        setAuthNotice('Gagal membaca data toko: ' + memErr.message);
        return;
      }

      if (!memberships || memberships.length === 0 || !memberships[0].tenant) {
        clearWorkspaceCache();
        state = null;
        setLoading(false);
        const suggested = currentUser.user_metadata?.full_name
          ? `Toko ${currentUser.user_metadata.full_name.split(' ')[0]}`
          : '';
        $('#onboardStoreName').value = suggested;
        showScreen('onboardingScreen');
        return;
      }

      activeTenant = memberships[0].tenant;
      activeRole = memberships[0].role || 'owner';
      if (activeTenant.is_active === false) {
        clearWorkspaceCache();
        setLoading(false);
        showScreen('authScreen');
        setAuthNotice('Akses toko Anda sedang nonaktif. Hubungi admin Stokar.');
        return;
      }

      // Check 60-day trial / subscription expiry
      if (isActiveTenantExpired()) {
        clearWorkspaceCache();
        state = null;
        setLoading(false);
        $('#expiredTitle').textContent = activeTenant.plan === 'pro'
          ? 'Masa Langganan Pro Berakhir'
          : 'Masa Trial 60 Hari Berakhir';
        $('#expiredDesc').textContent = `Toko "${activeTenant.name}" melewati masa berlaku (${formatDateID(getEffectiveExpiryDate())}). Semua data tetap aman. Upgrade ke Paket Pro untuk melanjutkan akses penuh.`;
        showScreen('expiredScreen');
        return;
      }

      // 2. Load months, products, and cashflows in parallel (narrow columns for faster mobile payload)
      const [monthsRes, productsRes, cashRes] = await Promise.all([
        sb.from('months').select('id, month_key, stor_paid, stor_paid_at').eq('tenant_id', activeTenant.id).order('month_key', { ascending: true }),
        sb.from('products').select('id, month_id, name, category, harga_stor, harga_jual, stok_awal, barang_laku, sort_order').eq('tenant_id', activeTenant.id).order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
        sb.from('cashflows').select('id, month_id, type, amount, description, tx_date').eq('tenant_id', activeTenant.id).order('tx_date', { ascending: false })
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
        monthsMap[mk].products.push({
          id: p.id,
          name: p.name,
          category: p.category || 'Umum',
          stor: p.harga_stor,
          jual: p.harga_jual,
          stokAwal: p.stok_awal,
          laku: p.barang_laku,
          sortOrder: p.sort_order || 0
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
      const visibleKeys = activeTenant.plan === 'pro'
        ? sortedKeys
        : sortedKeys.slice(-PLAN_LIMITS.free.maxMonths);
      const trimmedMonths = {};
      for (const k of visibleKeys) trimmedMonths[k] = monthsMap[k];

      const prevMonth = state?.activeMonth;
      state = {
        storeName: activeTenant.name,
        activeMonth: (prevMonth && trimmedMonths[prevMonth]) ? prevMonth : (visibleKeys[visibleKeys.length - 1] || currentMonthKey()),
        months: trimmedMonths
      };

      updatePlanVisibility();
      saveWorkspaceCache();
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      showScreen('appShell');
      setLoading(false);
      renderAll(true);
      maybeStartFirstTimeTour();
    } catch (err) {
      console.error('loadCloudWorkspace error:', err);
      setLoading(false);
      if (!state) {
        showScreen('authScreen');
        setAuthNotice('Gagal memuat data toko. Silakan coba muat ulang halaman.');
      } else {
        showToast('Gagal menyinkronkan data: ' + (err.message || 'Periksa koneksi internet.'));
      }
    } finally {
      workspaceLoadInFlight = false;
    }
  }

  async function bootstrapNewTenant(storeName) {
    setLoading(true, 'Menyiapkan ruang toko Anda...');
    try {
      // 1. Insert tenant with explicit 60-day trial expiry
      const { data: tenant, error: tErr } = await sb
        .from('tenants')
        .insert({
          owner_id: currentUser.id,
          name: storeName,
          plan: 'free',
          plan_expires_at: addDaysISO(todayISO(), PLAN_LIMITS.free.trialDays)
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

      await loadCloudWorkspace();
      showToast(`Ruang toko "${storeName}" siap digunakan!`);
      startInteractiveTour(true);
    } catch (err) {
      setLoading(false);
      showToast('Gagal membuat toko: ' + (err.message || err));
    }
  }

  function getActiveMonthData() {
    if (!state || !state.months) return null;
    return state.months[state.activeMonth] || null;
  }

  function computeMonthStats(monthData) {
    let omzet = 0, totalStor = 0, totalLaku = 0, totalStokAwal = 0, totalSisaStok = 0;
    let emptyCount = 0, lowCount = 0;

    for (const p of monthData.products) {
      const awal = Math.max(0, Number(p.stokAwal) || 0);
      const laku = Math.max(0, Number(p.laku) || 0);
      const sisa = Math.max(0, awal - laku);
      omzet += laku * (Number(p.jual) || 0);
      totalStor += laku * (Number(p.stor) || 0);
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

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(THEME_KEY, t);

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', t === 'dark' ? '#050507' : '#F4F5F8');

    const icon = t === 'dark' ? SUN_SVG : MOON_SVG;
    $$('.theme-icon-slot').forEach((el) => (el.innerHTML = icon));
    const label = $('.theme-label-text');
    if (label) label.textContent = t === 'dark' ? 'Tema Terang' : 'Tema Gelap';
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
  }

  // ================= NAVIGATION & TOAST =================
  function switchTab(tabName) {
    if (tabName === 'superadmin' && !isSuperadmin) {
      showToast('Akses ditolak: khusus Super Admin.');
      return;
    }
    if (tabName !== 'superadmin' && (isActiveTenantExpired() || !state)) {
      showScreen('expiredScreen');
      return;
    }
    activeTab = tabName;
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
    $$('.nav-btn, .bnav-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tabName));
    window.scrollTo(0, 0);
    if (tabName === 'superadmin') {
      loadSuperadminData();
    } else {
      renderAll();
    }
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
  function closeModal(id) { $(`#${id}`).classList.add('hidden'); }

  async function openAccountModal() {
    $('#accEmailLabel').textContent = currentUser ? currentUser.email : '-';
    const pro = isProPlan();
    const days = getDaysRemaining();
    const planLabel = pro ? 'Pro' : 'Free';
    const roleTag = activeRole === 'staff' ? ' | Pengelola' : '';
    const expText = days !== null ? ` | Sisa ${Math.max(0, days)} hari` : '';
    $('#accProStar').classList.toggle('hidden', !pro);
    $('#accPlanLabel').textContent = `${planLabel}${expText}${roleTag}`;
    $('#settingStoreName').value = state?.storeName || 'Toko Saya';
    $('#settingStoreName').disabled = !isOwnerRole();
    $('#btnSaveStoreName').classList.toggle('hidden', !isOwnerRole());
    $('#btnLogout').textContent = 'Logout';
    openModal('accountModal');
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

    const count = tenantMembers.length;
    const badge = $('#staffQuotaBadge');
    badge.textContent = `${count} / ${maxUsers} user`;
    badge.className = `sa-badge ${pro ? 'pro' : 'free'}`;

    listEl.innerHTML = tenantMembers.map((m) => {
      const isOwner = m.role === 'owner';
      const canRemove = isOwnerRole() && !isOwner;
      return `
        <div class="staff-row">
          <div>
            <strong>${escHtml(m.full_name || m.email || '-')}</strong>
            <div class="muted-text" style="font-size:0.74rem">${escHtml(m.email || '')}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span class="sa-badge ${isOwner ? 'active' : 'free'}">${isOwner ? 'Pemilik' : 'Pengelola'}</span>
            ${canRemove ? `<button type="button" class="mini-icon-btn danger" data-remove-staff="${m.user_id}" title="Hapus user">&times;</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    const canAdd = isOwnerRole() && pro && count < maxUsers;
    $('#addStaffForm').classList.toggle('hidden', !canAdd);
    $('#staffUpgradeHint').classList.toggle('hidden', pro || !isOwnerRole());
  }

  function openProductModal(product = null) {
    if (!product && !isProPlan()) {
      const md = getActiveMonthData();
      if (md.products.length >= PLAN_LIMITS.free.maxProducts) {
        openUpgradeModal(`Paket Gratis terbatas maksimal ${PLAN_LIMITS.free.maxProducts} produk. Upgrade ke Pro untuk menambah produk tanpa batas.`);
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
    updateMarginPreview();
    openModal('productModal');
    setTimeout(() => $('#prodName').focus(), 40);
  }

  function updateMarginPreview() {
    const diff = parseRpInput($('#prodJual').value) - parseRpInput($('#prodStor').value);
    $('#prodMarginPreview').innerHTML = `Estimasi laba per item: <strong>${formatRp(diff)}</strong>`;
  }

  function openRestockModal(productId) {
    const md = getActiveMonthData();
    if (!md) return;
    const p = md.products.find((item) => item.id === productId);
    if (!p) return;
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
        <strong>${p.stokAwal} &rarr; ${nextAwal}</strong>
      </div>
      <div>
        <span>Sisa Stok</span>
        <strong>${curSisa} &rarr; ${nextSisa}</strong>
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
    const nextAwal = p.stokAwal + qty;
    setSyncBadge('syncing', 'Menyimpan restock...');
    const { error } = await sb
      .from('products')
      .update({ stok_awal: nextAwal, updated_at: new Date().toISOString() })
      .eq('id', p.id)
      .eq('tenant_id', activeTenant.id);
    if (btn) btn.disabled = false;

    if (error) {
      setSyncBadge('error', 'Gagal sinkronisasi');
      showToast('Gagal menyimpan restock: ' + error.message);
      return;
    }
    p.stokAwal = nextAwal;
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    closeModal('restockModal');
    renderAll();
    showToast(`Restock +${qty} pcs untuk "${p.name}" tersimpan.`);
  }

  function openCashModal(tx = null) {
    if (tx && !isOwnerRole()) {
      showToast('Hanya Pemilik toko yang dapat mengubah catatan transaksi.');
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

  function openNewMonthModal(prefillKey = '') {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik toko yang dapat memulai bulan baru.');
      return;
    }
    if (!isProPlan() && Object.keys(state.months).length >= PLAN_LIMITS.free.maxMonths) {
      openUpgradeModal(`Free terbatas maksimal ${PLAN_LIMITS.free.maxMonths} bulan arsip rekap. Upgrade ke Pro untuk arsip bulanan unlimited.`);
      return;
    }
    let nextKey = prefillKey;
    if (!nextKey) {
      const [y, m] = state.activeMonth.split('-').map(Number);
      const nextDate = new Date(y, m, 1);
      nextKey = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}`;
    }
    $('#newMonthInput').value = nextKey;
    $('#carryOverStock').checked = true;
    openModal('newMonthModal');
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
    if (lakuEl) lakuEl.innerHTML = `${p.laku} &rarr; ${nextLaku}`;
    if (sisaEl) sisaEl.innerHTML = `${curSisa} &rarr; ${nextSisa}`;

    const inp = $('#confirmQtyInput');
    if (inp && Number(inp.value) !== qty) inp.value = String(qty);

    $$('[data-confirm-qty]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.confirmQty) === qty);
    });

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

    pendingCustomConfirm = null;
    pendingStepConfirm = { productId, direction, qty: 1, maxQty };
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
    `;
    updateStepConfirmUI();
    openModal('confirmStepModal');
    setTimeout(() => $('#btnConfirmStepOk').focus(), 30);
  }

  function adjustSold(productId, delta) {
    const md = getActiveMonthData();
    if (!md) return;
    const p = md.products.find((item) => item.id === productId);
    if (!p) return;

    const nextLaku = p.laku + delta;
    if (nextLaku < 0 || nextLaku > p.stokAwal) return;

    p.laku = nextLaku;
    saveWorkspaceCache();
    renderAll();

    // Debounced cloud sync per product (200ms) + safe flush on tab hide/close
    setSyncBadge('syncing', 'Menyimpan ke cloud...');
    pendingSoldUpdates.set(productId, p.laku);
    clearTimeout(soldSyncTimers.get(productId));
    soldSyncTimers.set(productId, setTimeout(async () => {
      pendingSoldUpdates.delete(productId);
      const { error } = await sb
        .from('products')
        .update({ barang_laku: p.laku, updated_at: new Date().toISOString() })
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
      const { error } = await sb
        .from('products')
        .update({ name, category, harga_stor: stor, harga_jual: jual, stok_awal: stokAwal, barang_laku: laku, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('tenant_id', activeTenant.id);
      if (error) {
        showToast('Gagal mengubah produk: ' + error.message);
        setSyncBadge('error', 'Gagal sinkronisasi');
        return;
      }
      const ex = md.products.find((p) => p.id === id);
      if (ex) Object.assign(ex, { name, category, stor, jual, stokAwal, laku });
      showToast(`"${name}" diperbarui.`);
    } else {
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
      md.products.push({ id: data.id, name, category, stor, jual, stokAwal, laku, sortOrder: data.sort_order });
      showToast(`"${name}" ditambahkan.`);
    }
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    closeModal('productModal');
    renderAll();
  }

  function deleteProduct(productId) {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik toko yang dapat menghapus produk.');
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

    const removed = md.products[idx];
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

    showToast(`"${removed.name}" dihapus.`, 'Batalkan', async () => {
      if (!lastDeletedProduct || !state.months[lastDeletedProduct.monthKey]) return;
      const target = lastDeletedProduct;
      lastDeletedProduct = null;
      const list = state.months[target.monthKey].products;

      setSyncBadge('syncing', 'Mengembalikan...');
      const p = target.product;
      const { data, error: insErr } = await sb.from('products').insert({
        tenant_id: activeTenant.id,
        month_id: target.monthId,
        name: p.name,
        category: p.category,
        harga_stor: p.stor,
        harga_jual: p.jual,
        stok_awal: p.stokAwal,
        barang_laku: p.laku,
        sort_order: p.sortOrder || target.index
      }).select().single();
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (!insErr && data) {
        list.splice(target.index, 0, { ...p, id: data.id });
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
        showToast('Hanya Pemilik toko yang dapat mengubah catatan transaksi.');
        return;
      }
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
      const ex = md.cashflows.find((t) => t.id === id);
      if (ex) Object.assign(ex, { type, amount, desc, date });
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
    md.cashflows.push({ id: data.id, type, amount, desc, date });
    closeModal('cashModal');
    renderAll();
    showToast('Catatan transaksi tersimpan.');
  }

  function requestDeleteCashflow(txId) {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik toko yang dapat menghapus catatan transaksi.');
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

  function requestToggleStorPaid() {
    if (!isOwnerRole()) {
      showToast('Hanya Pemilik toko yang dapat mengubah status setor.');
      return;
    }
    const md = getActiveMonthData();
    if (!md) return;
    const stats = computeMonthStats(md);
    const willBePaid = !md.storPaid;

    pendingStepConfirm = null;
    pendingCustomConfirm = () => toggleStorPaid();

    $('#confirmStepTitle').textContent = willBePaid ? 'Tandai Sudah Setor?' : 'Batalkan Status Setor?';
    $('#confirmStepBody').innerHTML = `
      <p class="muted-text" style="margin:0;line-height:1.5">
        ${willBePaid
          ? `Konfirmasi bahwa HPP bulan <strong>${formatMonthLabel(state.activeMonth)}</strong> sebesar <strong style="color:var(--text)">${formatRp(stats.totalStor)}</strong> sudah disetor?`
          : `Kembalikan status setor HPP bulan <strong>${formatMonthLabel(state.activeMonth)}</strong> menjadi belum disetor?`}
      </p>
    `;
    const okBtn = $('#btnConfirmStepOk');
    okBtn.textContent = willBePaid ? 'Ya, Sudah Setor' : 'Ya, Batalkan';
    okBtn.className = willBePaid ? 'btn-primary' : 'btn-danger-solid';
    openModal('confirmStepModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  async function toggleStorPaid() {
    const md = getActiveMonthData();
    md.storPaid = !md.storPaid;
    md.storPaidAt = md.storPaid ? todayISO() : null;
    renderAll();

    setSyncBadge('syncing', 'Menyimpan...');
    const { error } = await sb
      .from('months')
      .update({ stor_paid: md.storPaid, stor_paid_at: md.storPaidAt })
      .eq('id', md.id)
      .eq('tenant_id', activeTenant.id);
    setSyncBadge('', 'Tersinkronisasi ke cloud');
    if (error) {
      showToast('Gagal update status setor: ' + error.message);
      return;
    }
    showToast(md.storPaid ? 'HPP ditandai sudah disetor.' : 'Status setor dikembalikan ke belum disetor.');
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
    const prepared = source.products.map((p, idx) => ({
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
          sortOrder: p.sort_order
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
    state.storeName = clean;
    if (activeTenant) {
      setSyncBadge('syncing', 'Menyimpan...');
      const { error } = await sb
        .from('tenants')
        .update({ name: clean, updated_at: new Date().toISOString() })
        .eq('id', activeTenant.id);
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (error) {
        showToast('Gagal mengubah nama toko: ' + error.message);
        return;
      }
      activeTenant.name = clean;
    }
    closeModal('accountModal');
    renderAll(true);
    showToast('Nama toko diperbarui.');
  }

  // ================= RENDERING =================
  function renderBrandAndAccount() {
    const store = state?.storeName || 'Stokar';
    $('#sidebarStoreName').textContent = store;
    $('#dashboardStoreTitle').textContent = store;
  }

  function renderMonthSelector() {
    const sel = $('#monthSelect');
    const keys = Object.keys(state.months).sort().reverse();
    sel.innerHTML = keys
      .map((k) => `<option value="${k}" ${k === state.activeMonth ? 'selected' : ''}>${formatMonthLabel(k)}</option>`)
      .join('');
  }

  function renderDashboard() {
    const md = getActiveMonthData();
    if (!md) return;
    const stats = computeMonthStats(md);

    // 1. New Month Reminder Notification (every start of a new calendar month)
    const nmBanner = $('#newMonthBanner');
    const curCalKey = currentMonthKey();
    const latestKey = Object.keys(state.months).sort().pop();
    const isDismissed = sessionStorage.getItem(MONTH_REMINDER_DISMISS_KEY + curCalKey) === '1';
    const dayOfMonth = new Date().getDate();
    const needsNewMonth = !state.months[curCalKey] && curCalKey > (latestKey || '');
    const startOfMonthOnOldTab = dayOfMonth <= 5 && state.activeMonth < curCalKey && !state.months[curCalKey];

    if ((needsNewMonth || startOfMonthOnOldTab) && !isDismissed && isOwnerRole()) {
      nmBanner.innerHTML = `
        <span>Sudah memasuki bulan <strong>${formatMonthLabel(curCalKey)}</strong>. Mulai Bulan Baru agar sisa stok otomatis terbawa.</span>
        <div class="month-reminder-actions">
          <button type="button" class="btn-primary small" data-start-cal-month="${curCalKey}">Mulai Bulan Baru</button>
          <button type="button" class="mini-icon-btn" data-dismiss-month-rem="${curCalKey}" aria-label="Tutup">&times;</button>
        </div>
      `;
      nmBanner.classList.remove('hidden');
    } else {
      nmBanner.classList.add('hidden');
    }

    // 2. KPI Cards (Omzet Hero + 3 Notched Cards matching Foto 1)
    $('#kpiOmzet').textContent = formatRpCompact(stats.omzet);

    $('#kpiSisaStok').textContent = `${stats.totalSisaStok} pcs`;
    $('#kpiProdukCount').textContent = `${stats.productCount} jenis produk`;

    $('#kpiProfit').textContent = formatRpCompact(stats.labaBersih);
    $('#kpiProfitSub').textContent = 'Laba Bersih';

    $('#kpiTotalStor').textContent = formatRpCompact(stats.totalStor);
    $('#kpiKasSaldo').textContent = 'HPP';

    // 3. Trial / Plan Banner on Dashboard (only shown to Owner on Free)
    const trialBanner = $('#trialBanner');
    if (!isProPlan() && activeTenant && isOwnerRole()) {
      const days = getDaysRemaining();
      const daysText = days !== null ? `Sisa <strong>${Math.max(0, days)} hari</strong> trial` : 'Trial 60 hari';
      const prodUsed = md.products.length;
      trialBanner.className = 'trial-strip' + (days !== null && days <= 7 ? ' warning' : '');
      trialBanner.innerHTML = `
        <span><strong>Free</strong> | ${daysText} | Produk ${prodUsed}/${PLAN_LIMITS.free.maxProducts} | Rekap maks. ${PLAN_LIMITS.free.maxMonths} bln</span>
        <button type="button" class="text-link-btn" data-open-upgrade="1">Upgrade ke Pro &rarr;</button>
      `;
      trialBanner.classList.remove('hidden');
    } else {
      trialBanner.classList.add('hidden');
    }

    const banner = $('#lowStockBanner');
    if (stats.emptyCount > 0 || stats.lowCount > 0) {
      const parts = [];
      if (stats.emptyCount > 0) parts.push(`<strong>${stats.emptyCount} produk stok habis</strong>`);
      if (stats.lowCount > 0) parts.push(`<strong>${stats.lowCount} produk tersisa 1 pcs</strong>`);
      banner.innerHTML = `
        <span>Perhatian Stok: ${parts.join(', ')}</span>
        <button type="button" class="text-link-btn" data-filter-low="1">Lihat Stok Tipis &rarr;</button>
      `;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    const q = ($('#dashboardSearch').value || '').trim().toLowerCase();
    let list = md.products;
    if (q) {
      list = list.filter((p) => p.name.toLowerCase().includes(q) || (p.category || '').toLowerCase().includes(q));
    } else {
      // Keep original product order strictly fixed so items never jump when pressing + or -
      list = list.slice(0, 12);
    }

    const wrap = $('#quickSellList');
    const moreWrap = $('#quickSellMore');
    if (list.length === 0) {
      wrap.innerHTML = md.products.length === 0
        ? `<div class="empty-state">Belum ada produk di bulan ini. Ketuk tombol <strong>+ Tambah Produk</strong> di atas untuk menambah produk pertama Anda.</div>`
        : `<div class="empty-state">Tidak ada produk yang cocok dengan pencarian "${escHtml(q)}".</div>`;
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }

    wrap.innerHTML = list.map((p) => {
      const sisa = Math.max(0, p.stokAwal - p.laku);
      const pillClass = sisa === 0 ? 'empty' : sisa === 1 ? 'low' : '';
      const pillText = sisa === 0 ? 'Habis' : `Sisa ${sisa}`;
      return `
        <div class="quick-item">
          <div class="quick-info">
            <div class="quick-name" title="${escHtml(p.name)}">${escHtml(p.name)}</div>
            <div class="quick-meta">
              <span>Jual ${formatRp(p.jual)}</span>
              <span class="stock-pill ${pillClass}">${pillText}</span>
              ${sisa === 0 ? `<button type="button" class="quick-restock-btn" data-restock="${p.id}">+Restock</button>` : ''}
            </div>
          </div>
          <div class="stepper" aria-label="Atur barang laku ${escHtml(p.name)}">
            <button type="button" class="step-btn minus" data-step="-1" data-id="${p.id}" ${p.laku <= 0 ? 'disabled' : ''} aria-label="Kurangi laku">&minus;</button>
            <span class="step-val">${p.laku}</span>
            <button type="button" class="step-btn plus" data-step="1" data-id="${p.id}" ${sisa <= 0 ? 'disabled' : ''} aria-label="Tambah laku">+</button>
          </div>
        </div>
      `;
    }).join('');

    if (moreWrap) {
      if (!q && md.products.length > 12) {
        moreWrap.innerHTML = `
          <span>Menampilkan 12 dari <strong>${md.products.length}</strong> produk</span>
          <button type="button" class="text-link-btn" data-goto-all-products="1">Lihat Semua Produk &rarr;</button>
        `;
        moreWrap.classList.remove('hidden');
      } else {
        moreWrap.classList.add('hidden');
      }
    }
  }

  function renderCategoryFilter() {
    const md = getActiveMonthData();
    const sel = $('#categoryFilter');
    const prev = sel.value;
    const cats = [...new Set(md.products.map((p) => p.category || 'Lainnya'))];
    sel.innerHTML = `<option value="all">Semua Kategori (${md.products.length})</option>` +
      cats.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
    if (cats.includes(prev)) sel.value = prev;

    const dl = $('#categorySuggestions');
    if (dl) dl.innerHTML = cats.map((c) => `<option value="${escHtml(c)}"></option>`).join('');
  }

  function getFilteredProducts() {
    const md = getActiveMonthData();
    const q = ($('#stockSearch').value || '').trim().toLowerCase();
    const cat = $('#categoryFilter').value;
    const status = $('#statusFilter').value;

    return md.products.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !(p.category || '').toLowerCase().includes(q)) return false;
      if (cat !== 'all' && (p.category || 'Lainnya') !== cat) return false;
      const sisa = Math.max(0, p.stokAwal - p.laku);
      if (status === 'sold' && p.laku <= 0) return false;
      if (status === 'low' && sisa > 1) return false;
      if (status === 'empty' && sisa !== 0) return false;
      return true;
    });
  }

  function renderStock() {
    renderCategoryFilter();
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

    if (stockViewMode === 'cards') {
      cardsWrap.innerHTML = items.map((p) => {
        const sisa = Math.max(0, p.stokAwal - p.laku);
        const totalStor = p.laku * p.stor;
        const laba = p.laku * (p.jual - p.stor);
        const pillClass = sisa === 0 ? 'empty' : sisa === 1 ? 'low' : '';
        return `
          <article class="prod-card">
            <div class="prod-card-top">
              <div>
                <span class="prod-cat">${escHtml(p.category || 'Umum')} <span class="stock-pill ${pillClass}">Sisa ${sisa} / ${p.stokAwal}</span></span>
                <h3 class="prod-title">${escHtml(p.name)}</h3>
              </div>
              <div class="prod-actions">
                <button type="button" class="restock-mini-btn" data-restock="${p.id}" title="Restock barang masuk" aria-label="Restock ${escHtml(p.name)}">+Stok</button>
                <button type="button" class="mini-icon-btn" data-edit="${p.id}" title="Edit produk" aria-label="Edit ${escHtml(p.name)}">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                </button>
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
                <small>HPP (Total Modal)</small>
                <strong>${totalStor > 0 ? formatRp(totalStor) : 'Rp -'}</strong>
              </div>
              <div class="stepper">
                <button type="button" class="step-btn minus" data-step="-1" data-id="${p.id}" ${p.laku <= 0 ? 'disabled' : ''}>&minus;</button>
                <span class="step-val" title="Barang Laku">${p.laku}</span>
                <button type="button" class="step-btn plus" data-step="1" data-id="${p.id}" ${sisa <= 0 ? 'disabled' : ''}>+</button>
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
        const cat = p.category || 'Umum';
        if (cat !== lastCat) {
          rows.push(`<tr class="cat-divider"><td colspan="9">${escHtml(cat)}</td></tr>`);
          lastCat = cat;
        }
        const sisa = Math.max(0, p.stokAwal - p.laku);
        const totalStor = p.laku * p.stor;
        const laba = p.laku * (p.jual - p.stor);

        sumAwal += p.stokAwal; sumLaku += p.laku; sumAkhir += sisa; sumStor += totalStor; sumLaba += laba;

        rows.push(`
          <tr>
            <td><strong>${escHtml(p.name)}</strong></td>
            <td class="num">${formatRp(p.stor)}</td>
            <td class="num">${formatRp(p.jual)}</td>
            <td class="num">${p.stokAwal}</td>
            <td class="center">
              <div class="table-stepper">
                <button type="button" class="table-step-btn" data-step="-1" data-id="${p.id}" ${p.laku <= 0 ? 'disabled' : ''}>&minus;</button>
                <span style="min-width:22px;display:inline-block;font-weight:800">${p.laku}</span>
                <button type="button" class="table-step-btn plus" data-step="1" data-id="${p.id}" ${sisa <= 0 ? 'disabled' : ''}>+</button>
              </div>
            </td>
            <td class="num"><span class="stock-pill ${sisa === 0 ? 'empty' : sisa === 1 ? 'low' : ''}">${sisa}</span></td>
            <td class="num"><strong>${totalStor > 0 ? formatRp(totalStor) : 'Rp -'}</strong></td>
            <td class="num text-green">${laba > 0 ? formatRp(laba) : '-'}</td>
            <td class="center">
              <div class="prod-actions" style="justify-content:center">
                <button type="button" class="restock-mini-btn" data-restock="${p.id}" title="Restock">+Stok</button>
                <button type="button" class="mini-icon-btn" data-edit="${p.id}" title="Edit">&#9998;</button>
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

  function renderCashflow() {
    const md = getActiveMonthData();
    const stats = computeMonthStats(md);

    $('#cfTotalIn').textContent = formatRp(stats.totalMasuk);
    $('#cfInDetail').textContent = `Omzet ${formatRp(stats.omzet)} + Lainnya ${formatRp(stats.cashIn)}`;

    $('#cfTotalOut').textContent = formatRp(stats.totalKeluar);
    $('#cfOutDetail').textContent = `HPP ${formatRp(stats.totalStor)} + Pengeluaran ${formatRp(stats.cashOut)}`;

    $('#cfNetBalance').textContent = formatRp(stats.labaBersih);

    $('#cfAutoOmzet').textContent = formatRp(stats.omzet);
    $('#cfAutoStor').textContent = formatRp(stats.totalStor);
    $('#cfAutoMargin').textContent = formatRp(stats.marginJual);

    const storBtn = $('#btnMarkStorPaid');
    storBtn.textContent = md.storPaid ? '✓ Sudah Disetor (Batal)' : 'Tandai Sudah Setor';
    storBtn.style.borderColor = md.storPaid ? 'var(--accent-green)' : '';

    let txs = [...(md.cashflows || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    if (cashFilter !== 'all') txs = txs.filter((t) => t.type === cashFilter);

    const wrap = $('#cashflowList');
    if (txs.length === 0) {
      wrap.innerHTML = `<div class="empty-state">Belum ada catatan pemasukan atau pengeluaran tambahan bulan ini.<br/>Ketuk <strong>+ Catat Transaksi</strong> jika ada biaya operasional seperti plastik, ongkir, dll.</div>`;
      return;
    }

    wrap.innerHTML = txs.map((tx) => {
      const isIn = tx.type === 'in';
      return `
        <div class="tx-item">
          <div class="tx-left">
            <div class="tx-icon ${isIn ? 'in' : 'out'}">${isIn ? '+' : '&minus;'}</div>
            <div>
              <div class="tx-desc">${escHtml(tx.desc)}</div>
              <div class="tx-date">${escHtml(tx.date || '')} | ${isIn ? 'Pemasukan' : 'Pengeluaran'}</div>
            </div>
          </div>
          <div class="tx-right">
            <span class="tx-amount ${isIn ? 'in' : 'out'}">${isIn ? '+' : '-'}${formatRp(tx.amount)}</span>
            ${isOwnerRole() ? `
              <button type="button" class="mini-icon-btn" data-edit-tx="${tx.id}" title="Ubah catatan" aria-label="Ubah catatan">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
              </button>
              <button type="button" class="mini-icon-btn danger" data-del-tx="${tx.id}" title="Hapus catatan" aria-label="Hapus catatan">&times;</button>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  function renderRecap() {
    const md = getActiveMonthData();
    const stats = computeMonthStats(md);
    const label = formatMonthLabel(state.activeMonth);

    $('#recapMonthTitle').textContent = `Ringkasan ${label}`;
    $('#printTitle').textContent = `${state.storeName || 'Stokar'} | Laporan Rekap Bulanan`;
    $('#printPeriodLabel').textContent = `Periode: ${label} | Stokar (Catat & Profit) | Dicetak ${new Date().toLocaleDateString('id-ID')}`;

    const keys = Object.keys(state.months).sort();
    const series = keys.map((k) => ({ key: k, stats: computeMonthStats(state.months[k]) }));
    const maxVal = Math.max(10000, ...series.map((s) => Math.max(s.stats.omzet, s.stats.totalStor, Math.abs(s.stats.labaBersih))));

    $('#monthlyChart').innerHTML = series.map((s) => {
      const hOmzet = Math.max(4, Math.round((s.stats.omzet / maxVal) * 130));
      const hStor = Math.max(4, Math.round((s.stats.totalStor / maxVal) * 130));
      const hLaba = Math.max(4, Math.round((Math.max(0, s.stats.labaBersih) / maxVal) * 130));
      return `
        <div class="chart-group ${s.key === state.activeMonth ? 'active' : ''}" data-pick-month="${s.key}" style="cursor:pointer" title="Klik untuk lihat ${formatMonthLabel(s.key)}">
          <div class="chart-bars">
            <div class="bar lime" style="height:${hOmzet}px" title="Omzet: ${formatRp(s.stats.omzet)}"></div>
            <div class="bar teal" style="height:${hStor}px" title="HPP: ${formatRp(s.stats.totalStor)}"></div>
            <div class="bar green" style="height:${hLaba}px" title="Laba: ${formatRp(s.stats.labaBersih)}"></div>
          </div>
          <span class="chart-label">${formatShortMonth(s.key)}</span>
        </div>
      `;
    }).join('');

    $('#recapSummaryList').innerHTML = `
      <div class="recap-dl-row"><dt>Total Jenis Produk</dt><dd>${stats.productCount} produk</dd></div>
      <div class="recap-dl-row"><dt>Total Barang Terjual</dt><dd>${stats.totalLaku} pcs</dd></div>
      <div class="recap-dl-row"><dt>Total Sisa Stok Akhir</dt><dd>${stats.totalSisaStok} pcs</dd></div>
      <div class="recap-dl-row"><dt>Omzet</dt><dd>${formatRp(stats.omzet)}</dd></div>
      <div class="recap-dl-row"><dt>HPP (Total Modal)</dt><dd>${formatRp(stats.totalStor)} ${md.storPaid ? '(Lunas)' : ''}</dd></div>
      <div class="recap-dl-row"><dt>Margin Penjualan</dt><dd>${formatRp(stats.marginJual)}</dd></div>
      <div class="recap-dl-row"><dt>Pemasukan Kas Lain</dt><dd>+${formatRp(stats.cashIn)}</dd></div>
      <div class="recap-dl-row"><dt>Pengeluaran Kas Lain</dt><dd>-${formatRp(stats.cashOut)}</dd></div>
      <div class="recap-dl-row"><dt>Laba / Saldo Bersih Bulan Ini</dt><dd class="text-green">${formatRp(stats.labaBersih)}</dd></div>
    `;

    const sold = md.products.filter((p) => p.laku > 0).sort((a, b) => b.laku - a.laku || (b.laku * b.jual) - (a.laku * a.jual));
    const topWrap = $('#topProductsList');
    if (sold.length === 0) {
      topWrap.innerHTML = `<div class="empty-state">Belum ada produk yang terjual bulan ini.</div>`;
    } else {
      topWrap.innerHTML = sold.slice(0, 5).map((p, i) => `
        <div class="top-row">
          <span class="top-rank">${i + 1}</span>
          <div class="top-info">
            <div class="top-name">${escHtml(p.name)}</div>
            <div class="top-sub">${p.laku} pcs laku | HPP ${formatRp(p.laku * p.stor)}</div>
          </div>
          <strong class="text-green">+${formatRp(p.laku * (p.jual - p.stor))}</strong>
        </div>
      `).join('');
    }

    const tbody = $('#recapTableBody');
    const tfoot = $('#recapTableFoot');
    if (sold.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="center" style="padding:24px;color:var(--text-muted)">Belum ada barang terjual pada bulan ini.</td></tr>`;
      tfoot.innerHTML = '';
    } else {
      tbody.innerHTML = sold.map((p) => {
        const sisa = Math.max(0, p.stokAwal - p.laku);
        const totStor = p.laku * p.stor;
        const totOmzet = p.laku * p.jual;
        return `
          <tr>
            <td><strong>${escHtml(p.name)}</strong></td>
            <td class="num">${formatRp(p.stor)}</td>
            <td class="num">${formatRp(p.jual)}</td>
            <td class="num">${p.stokAwal}</td>
            <td class="num"><strong>${p.laku}</strong></td>
            <td class="num">${sisa}</td>
            <td class="num"><strong>${formatRp(totStor)}</strong></td>
            <td class="num">${formatRp(totOmzet)}</td>
            <td class="num text-green">${formatRp(totOmzet - totStor)}</td>
          </tr>
        `;
      }).join('');

      tfoot.innerHTML = `
        <tr>
          <td colspan="4">TOTAL PENJUALAN (${sold.length} produk laku)</td>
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
    saveWorkspaceCache();
    if (activeTab === 'dashboard') renderDashboard();
    else if (activeTab === 'stock') renderStock();
    else if (activeTab === 'cashflow') renderCashflow();
    else if (activeTab === 'recap') renderRecap();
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
    if (!isOwnerRole()) {
      showToast('Fitur Unduh Excel khusus untuk Pemilik toko.');
      return;
    }
    if (!isProPlan()) {
      openUpgradeModal('Fitur Unduh Excel (.xlsx) khusus untuk Pro. Upgrade sekarang untuk ekspor laporan bulanan rapi ke Excel.');
      return;
    }
    const btn = $('#btnExportCsv');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Menyiapkan Excel...';

    try {
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js');
      const ExcelJS = window.ExcelJS;
      if (!ExcelJS) throw new Error('ExcelJS tidak tersedia');

      const md = getActiveMonthData();
      const stats = computeMonthStats(md);
      const label = formatMonthLabel(state.activeMonth);
      const store = state.storeName || 'Stokar';
      const printed = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' });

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

      // ---- SHEET 1: Rekap Bulanan ----
      const ws = wb.addWorksheet('Rekap Bulanan', { views: [{ showGridLines: true }] });
      ws.columns = [
        { width: 5 },  // A: No
        { width: 28 }, // B: Produk
        { width: 16 }, // C: Kategori
        { width: 15 }, // D: Harga Modal
        { width: 15 }, // E: Harga Jual
        { width: 11 }, // F: Stok Awal
        { width: 12 }, // G: Barang Laku
        { width: 11 }, // H: Stok Akhir
        { width: 17 }, // I: HPP (Total Modal)
        { width: 17 }, // J: Omzet
        { width: 17 }  // K: Laba
      ];

      // Title Banner (Dark Obsidian + Lime Accent)
      ws.mergeCells('A1:K1');
      const titleCell = ws.getCell('A1');
      titleCell.value = `${store.toUpperCase()} | REKAP BULANAN`;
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
        { range: 'I4:K4', valRange: 'I5:K5', title: 'HPP (TOTAL MODAL)', value: stats.totalStor, fmt: RP_FMT, bg: 'FF3CD1C1' }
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
      const headers = ['NO', 'PRODUK', 'KATEGORI', 'HARGA MODAL', 'HARGA JUAL', 'STOK AWAL', 'LAKU', 'STOK AKHIR', 'HPP (MODAL)', 'OMZET', 'LABA'];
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
      if (md.products.length === 0) {
        ws.mergeCells(`A${rowIdx}:K${rowIdx}`);
        const emptyCell = ws.getCell(`A${rowIdx}`);
        emptyCell.value = 'Belum ada produk tercatat pada bulan ini.';
        emptyCell.font = { name: FONT_NAME, size: 10, italic: true, color: { argb: 'FF616778' } };
        emptyCell.alignment = { vertical: 'middle', horizontal: 'center' };
        ws.getRow(rowIdx).height = 24;
        rowIdx++;
      } else {
        md.products.forEach((p, idx) => {
          const sisa = Math.max(0, p.stokAwal - p.laku);
          const totHpp = p.laku * p.stor;
          const totOmzet = p.laku * p.jual;
          const totLaba = totOmzet - totHpp;
          const row = ws.getRow(rowIdx);
          row.height = 22;
          const vals = [idx + 1, p.name, p.category || 'Umum', p.stor, p.jual, p.stokAwal, p.laku, sisa, totHpp, totOmzet, totLaba];
          const isAlt = idx % 2 === 1;

          vals.forEach((v, colIdx) => {
            const c = row.getCell(colIdx + 1);
            c.value = v;
            c.font = {
              name: FONT_NAME,
              size: 10,
              bold: colIdx === 1 || colIdx === 10,
              color: { argb: colIdx === 10 && totLaba > 0 ? 'FF128231' : 'FF101218' }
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
      const totVals = ['', `TOTAL (${md.products.length} Produk)`, '', '', '', stats.totalStokAwal, stats.totalLaku, stats.totalSisaStok, stats.totalStor, stats.omzet, stats.marginJual];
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
      const summaryItems = [
        ['Omzet Penjualan', stats.omzet, false],
        ['HPP (Total Modal Laku)', stats.totalStor, false],
        ['Margin Penjualan', stats.marginJual, false],
        ['Pemasukan Kas Tambahan', stats.cashIn, false],
        ['Pengeluaran Kas Tambahan', -stats.cashOut, false],
        ['LABA BERSIH BULAN INI', stats.labaBersih, true]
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

      const txs = [...(md.cashflows || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      if (txs.length === 0) {
        wsCf.mergeCells('A4:E4');
        const ec = wsCf.getCell('A4');
        ec.value = 'Belum ada catatan pemasukan atau pengeluaran tambahan bulan ini.';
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
      a.download = `Rekap_${safeFileSlug(store)}_${state.activeMonth}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('File Excel (.xlsx) berhasil diunduh.');
    } catch (err) {
      console.error(err);
      showToast('Gagal membuat file Excel: ' + (err.message || 'Periksa koneksi internet Anda.'));
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  // ================= EXPORT PDF (.pdf) WITH APP THEME =================
  async function exportPDF() {
    if (!isOwnerRole()) {
      showToast('Fitur Unduh PDF khusus untuk Pemilik toko.');
      return;
    }
    if (!isProPlan()) {
      openUpgradeModal('Fitur Unduh PDF khusus untuk Pro. Upgrade sekarang untuk mengunduh laporan PDF berdesain profesional.');
      return;
    }
    const btn = $('#btnPrintRecap');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Menyiapkan PDF...';

    try {
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js');
      await loadScriptOnce('https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.4/dist/jspdf.plugin.autotable.min.js');

      const { jsPDF } = window.jspdf || {};
      if (!jsPDF) throw new Error('jsPDF tidak tersedia');

      const md = getActiveMonthData();
      const stats = computeMonthStats(md);
      const label = formatMonthLabel(state.activeMonth);
      const store = state.storeName || 'Stokar';
      const printed = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' });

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
      doc.text('STOKAR (CATAT & PROFIT) | LAPORAN REKAP BULANAN', margin + 8, 19);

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
        { title: 'HPP', val: formatRp(stats.totalStor), sub: 'Total modal', rgb: [60, 209, 193] }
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

      const tableRows = md.products.map((p, idx) => {
        const sisa = Math.max(0, p.stokAwal - p.laku);
        const totHpp = p.laku * p.stor;
        const totOmzet = p.laku * p.jual;
        const totLaba = totOmzet - totHpp;
        return [
          String(idx + 1),
          p.name,
          formatRp(p.stor),
          formatRp(p.jual),
          String(p.stokAwal),
          String(p.laku),
          String(sisa),
          formatRp(totHpp),
          formatRp(totOmzet),
          formatRp(totLaba)
        ];
      });

      if (tableRows.length === 0) {
        tableRows.push(['-', 'Belum ada produk tercatat pada bulan ini', '-', '-', '0', '0', '0', 'Rp 0', 'Rp 0', 'Rp 0']);
      }

      doc.autoTable({
        startY: y,
        margin: { left: margin, right: margin },
        head: [['No', 'Produk', 'Modal', 'Jual', 'Awal', 'Laku', 'Sisa', 'HPP', 'Omzet', 'Laba']],
        body: tableRows,
        foot: [['', `TOTAL (${md.products.length} produk)`, '', '', String(stats.totalStokAwal), String(stats.totalLaku), String(stats.totalSisaStok), formatRp(stats.totalStor), formatRp(stats.omzet), formatRp(stats.marginJual)]],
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

      doc.autoTable({
        startY: fy + 3,
        margin: { left: margin, right: margin },
        body: [
          ['Omzet Penjualan', formatRp(stats.omzet)],
          ['HPP (Total Modal Laku)', formatRp(stats.totalStor)],
          ['Margin Penjualan', formatRp(stats.marginJual)],
          ['Pemasukan Kas Tambahan', `+${formatRp(stats.cashIn)}`],
          ['Pengeluaran Kas Tambahan', `-${formatRp(stats.cashOut)}`],
          ['LABA BERSIH BULAN INI', formatRp(stats.labaBersih)]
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

      doc.save(`Rekap_${safeFileSlug(store)}_${state.activeMonth}.pdf`);
      showToast('File PDF berhasil diunduh.');
    } catch (err) {
      console.error(err);
      showToast('Gagal membuat file PDF: ' + (err.message || 'Periksa koneksi internet Anda.'));
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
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
      options: { redirectTo: window.location.origin + window.location.pathname }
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
    $('#logoutEmailPreview').textContent = currentUser?.email || 'Anda';
    openModal('confirmLogoutModal');
    setTimeout(() => $('#btnConfirmLogoutOk').focus(), 30);
  }

  async function handleLogout() {
    closeModal('confirmLogoutModal');
    closeModal('accountModal');
    flushPendingSoldUpdates();
    clearWorkspaceCache();
    if (sb) {
      await sb.auth.signOut();
    }
    currentUser = null;
    activeTenant = null;
    isSuperadmin = false;
    saTenants = [];
    saUsers = [];
    updateSuperadminVisibility();
    state = null;
    showScreen('authScreen');
  }

  // ================= SUPER ADMIN CONSOLE =================
  function updateSuperadminVisibility() {
    $$('.superadmin-only').forEach((el) => el.classList.toggle('hidden', !isSuperadmin));
  }

  function formatDateID(iso) {
    if (!iso) return '-';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch {
      return String(iso);
    }
  }

  function formatDateTimeID(iso) {
    if (!iso) return 'Belum pernah';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch {
      return String(iso);
    }
  }

  function isTenantExpired(t) {
    if (!t.plan_expires_at) return false;
    return t.plan_expires_at < todayISO();
  }

  async function loadSuperadminData() {
    if (!sb || !isSuperadmin) return;
    setSyncBadge('syncing', 'Memuat Admin...');
    const [tenantsRes, usersRes] = await Promise.all([
      sb.rpc('admin_list_tenants'),
      sb.rpc('admin_list_users')
    ]);
    setSyncBadge('', 'Tersinkronisasi ke cloud');

    if (tenantsRes.error) {
      showToast('Gagal memuat data Super Admin: ' + tenantsRes.error.message);
      return;
    }
    saTenants = tenantsRes.data || [];
    saUsers = usersRes.data || [];

    const dl = $('#saUserEmailList');
    if (dl) {
      dl.innerHTML = saUsers.map((u) => `<option value="${escHtml(u.email)}">${escHtml(u.full_name || u.email)}</option>`).join('');
    }
    renderSuperadmin();
  }

  function renderSuperadmin() {
    if (!isSuperadmin) return;

    const totalTenants = saTenants.length;
    const activeCount = saTenants.filter((t) => t.is_active).length;
    const inactiveCount = totalTenants - activeCount;
    const proCount = saTenants.filter((t) => t.plan === 'pro').length;
    const freeCount = totalTenants - proCount;
    const totalProducts = saTenants.reduce((s, t) => s + Number(t.product_count || 0), 0);
    const totalOmzet = saTenants.reduce((s, t) => s + Number(t.total_omzet || 0), 0);
    const totalStor = saTenants.reduce((s, t) => s + Number(t.total_stor || 0), 0);

    $('#saTotalTenants').textContent = `${totalTenants}`;
    $('#saActiveBreakdown').textContent = `${activeCount} aktif, ${inactiveCount} nonaktif`;
    $('#saProCount').textContent = `${proCount}`;
    $('#saFreeCount').textContent = `${freeCount} paket gratis`;
    $('#saTotalUsers').textContent = `${saUsers.length}`;
    $('#saTotalProducts').textContent = `${totalProducts} produk terkelola`;
    $('#saTotalOmzet').textContent = formatRpCompact(totalOmzet);
    $('#saTotalStor').textContent = `Total HPP ${formatRpCompact(totalStor)}`;

    const listEl = $('#saTenantsList');
    const usersWrap = $('#saUsersWrap');
    listEl.classList.toggle('hidden', saViewMode !== 'tenants');
    usersWrap.classList.toggle('hidden', saViewMode !== 'users');

    const q = ($('#saSearch').value || '').trim().toLowerCase();
    const filter = $('#saFilter').value;

    if (saViewMode === 'tenants') {
      const filtered = saTenants.filter((t) => {
        if (q) {
          const hay = `${t.name} ${t.owner_email || ''} ${t.owner_name || ''} ${t.admin_notes || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (filter === 'active' && !t.is_active) return false;
        if (filter === 'inactive' && t.is_active) return false;
        if (filter === 'pro' && t.plan !== 'pro') return false;
        if (filter === 'free' && t.plan !== 'free') return false;
        if (filter === 'expired' && !isTenantExpired(t)) return false;
        return true;
      });

      if (filtered.length === 0) {
        listEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1">Tidak ada tenant yang cocok dengan filter saat ini.</div>`;
        return;
      }

      listEl.innerHTML = filtered.map((t) => {
        const expired = isTenantExpired(t);
        return `
          <article class="sa-card ${t.is_active ? '' : 'suspended'}">
            <div class="sa-card-head">
              <div>
                <h3 class="sa-card-title">${escHtml(t.name)}</h3>
                <div class="sa-owner-line">
                  <strong>${escHtml(t.owner_name || 'Tanpa Nama')}</strong> (${escHtml(t.owner_email || '-')})
                </div>
              </div>
              <div class="sa-badges">
                <span class="sa-badge ${t.is_active ? 'active' : 'inactive'}">${t.is_active ? 'Aktif' : 'Nonaktif'}</span>
                <span class="sa-badge ${t.plan === 'pro' ? 'pro' : 'free'}">${t.plan === 'pro' ? 'PRO' : 'GRATIS'}</span>
                ${expired ? '<span class="sa-badge expired">Jatuh Tempo</span>' : ''}
              </div>
            </div>

            <div class="sa-profile-rows">
              <div>Login via: <strong>${escHtml((t.owner_provider || 'email').toUpperCase())}</strong> | Daftar: <strong>${formatDateID(t.created_at)}</strong></div>
              <div>Login terakhir: <strong>${formatDateTimeID(t.owner_last_sign_in)}</strong></div>
              <div>Masa berlaku: <strong>${t.plan_expires_at ? formatDateID(t.plan_expires_at) : 'Tidak dibatasi'}</strong> | Anggota: <strong>${t.member_count || 1}</strong></div>
            </div>

            ${t.admin_notes ? `<div class="sa-note-box"><strong>Catatan:</strong> ${escHtml(t.admin_notes)}</div>` : ''}

            <div class="sa-meta-grid">
              <div><span class="pm-label">Bulan</span><span class="pm-val">${t.month_count || 0}</span></div>
              <div><span class="pm-label">Produk</span><span class="pm-val">${t.product_count || 0}</span></div>
              <div><span class="pm-label">Terjual</span><span class="pm-val">${t.total_laku || 0} pcs</span></div>
              <div><span class="pm-label">Omzet</span><span class="pm-val text-green">${formatRpCompact(t.total_omzet || 0)}</span></div>
            </div>

            <div class="sa-card-actions">
              <button type="button" class="btn-secondary small" data-sa-detail="${t.id}">Profil</button>
              <button type="button" class="btn-secondary small" data-sa-edit="${t.id}">Kelola</button>
              <button type="button" class="btn-secondary small" data-sa-toggle="${t.id}">${t.is_active ? 'Suspend' : 'Aktifkan'}</button>
              <button type="button" class="btn-danger-ghost" style="padding:7px 11px;font-size:0.8rem" data-sa-del="${t.id}">Hapus</button>
            </div>
          </article>
        `;
      }).join('');
    } else {
      const filteredUsers = saUsers.filter((u) => {
        if (!q) return true;
        return `${u.full_name || ''} ${u.email || ''} ${u.provider || ''}`.toLowerCase().includes(q);
      });

      const tbody = $('#saUsersTableBody');
      if (filteredUsers.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="center" style="padding:24px;color:var(--text-muted)">Tidak ada akun user ditemukan.</td></tr>`;
        return;
      }

      tbody.innerHTML = filteredUsers.map((u) => `
        <tr>
          <td>
            <strong>${escHtml(u.full_name || '-')}</strong>
            <div class="muted-text" style="font-size:0.78rem">${escHtml(u.email || '-')}</div>
          </td>
          <td><span class="sa-badge free">${escHtml((u.provider || 'email').toUpperCase())}</span></td>
          <td class="num"><strong>${u.tenant_count || 0}</strong></td>
          <td>${formatDateID(u.created_at)}</td>
          <td>${formatDateTimeID(u.last_sign_in_at)}</td>
          <td class="center">
            <button type="button" class="btn-secondary small" data-sa-add-for="${escHtml(u.email || '')}">+ Buat Toko</button>
          </td>
        </tr>
      `).join('');
    }
  }

  function openAdminAddModal(prefillEmail = '') {
    $('#adminAddTenantForm').reset();
    if (prefillEmail) $('#saAddEmail').value = prefillEmail;
    openModal('adminAddTenantModal');
    setTimeout(() => (prefillEmail ? $('#saAddName') : $('#saAddEmail')).focus(), 40);
  }

  function openAdminEditModal(tenantId) {
    const t = saTenants.find((item) => item.id === tenantId);
    if (!t) return;
    $('#saEditId').value = t.id;
    $('#saEditOwnerSummary').innerHTML = `<strong>${escHtml(t.owner_name || '-')}</strong><div class="muted-text">${escHtml(t.owner_email || '-')} | ID: ${escHtml(t.id.slice(0, 8))}...</div>`;
    $('#saEditName').value = t.name;
    $('#saEditPlan').value = t.plan || 'free';
    $('#saEditStatus').value = t.is_active ? 'true' : 'false';
    $('#saEditExpires').value = t.plan_expires_at || '';
    $('#saEditNotes').value = t.admin_notes || '';
    openModal('adminEditTenantModal');
  }

  function openAdminDetailModal(tenantId) {
    const t = saTenants.find((item) => item.id === tenantId);
    if (!t) return;
    saDetailTenantId = t.id;
    $('#adminDetailTenantTitle').textContent = `Profil: ${t.name}`;
    $('#saDetailBody').innerHTML = `
      <div class="recap-dl-row"><dt>Nama Toko</dt><dd>${escHtml(t.name)}</dd></div>
      <div class="recap-dl-row"><dt>ID Tenant</dt><dd style="font-size:0.75rem">${escHtml(t.id)}</dd></div>
      <div class="recap-dl-row"><dt>Pemilik</dt><dd>${escHtml(t.owner_name || '-')}</dd></div>
      <div class="recap-dl-row"><dt>Email Pemilik</dt><dd>${escHtml(t.owner_email || '-')}</dd></div>
      <div class="recap-dl-row"><dt>Metode Login</dt><dd>${escHtml((t.owner_provider || 'email').toUpperCase())}</dd></div>
      <div class="recap-dl-row"><dt>Tanggal Daftar</dt><dd>${formatDateTimeID(t.created_at)}</dd></div>
      <div class="recap-dl-row"><dt>Terakhir Login</dt><dd>${formatDateTimeID(t.owner_last_sign_in)}</dd></div>
      <div class="recap-dl-row"><dt>Status Akses</dt><dd>${t.is_active ? 'Aktif' : 'Nonaktif (Suspend)'}</dd></div>
      <div class="recap-dl-row"><dt>Paket Langganan</dt><dd>${t.plan === 'pro' ? 'PRO' : 'GRATIS'}</dd></div>
      <div class="recap-dl-row"><dt>Jatuh Tempo</dt><dd>${t.plan_expires_at ? formatDateID(t.plan_expires_at) : 'Tidak dibatasi'}</dd></div>
      <div class="recap-dl-row"><dt>Anggota / Bulan / Produk</dt><dd>${t.member_count || 1} / ${t.month_count || 0} / ${t.product_count || 0}</dd></div>
      <div class="recap-dl-row"><dt>Total Terjual / Omzet</dt><dd>${t.total_laku || 0} pcs / ${formatRp(t.total_omzet || 0)}</dd></div>
      <div class="recap-dl-row"><dt>Total HPP</dt><dd>${formatRp(t.total_stor || 0)}</dd></div>
      <div class="recap-dl-row"><dt>Catatan Admin</dt><dd style="white-space:normal;text-align:right">${escHtml(t.admin_notes || '-')}</dd></div>
    `;
    openModal('adminDetailTenantModal');
  }

  function openAdminDeleteModal(tenantId) {
    const t = saTenants.find((item) => item.id === tenantId);
    if (!t) return;
    $('#saDelId').value = t.id;
    $('#saDelExpectedName').value = t.name;
    $('#saDelWarningText').innerHTML = `
      Anda akan menghapus permanen tenant <strong>"${escHtml(t.name)}"</strong> (${escHtml(t.owner_email || '-')}).<br/>
      Seluruh data <strong>${t.month_count || 0} bulan</strong> dan <strong>${t.product_count || 0} produk</strong> milik toko ini akan terhapus permanen dan <strong>tidak dapat dikembalikan</strong>.
    `;
    $('#saDelConfirmInput').value = '';
    $('#btnSaDelSubmit').disabled = true;
    openModal('adminDeleteTenantModal');
    setTimeout(() => $('#saDelConfirmInput').focus(), 40);
  }

  function toggleAdminTenantActive(tenantId) {
    const t = saTenants.find((item) => item.id === tenantId);
    if (!t) return;
    const nextActive = !t.is_active;
    const actionText = nextActive ? 'mengaktifkan kembali' : 'menonaktifkan (suspend)';

    pendingStepConfirm = null;
    pendingCustomConfirm = async () => {
      setSyncBadge('syncing', 'Memperbarui...');
      const { error } = await sb.rpc('admin_update_tenant', {
        p_tenant_id: t.id,
        p_name: t.name,
        p_plan: t.plan,
        p_is_active: nextActive,
        p_plan_expires_at: t.plan_expires_at || null,
        p_admin_notes: t.admin_notes || ''
      });
      setSyncBadge('', 'Tersinkronisasi ke cloud');
      if (error) {
        showToast('Gagal mengubah status: ' + error.message);
        return;
      }
      showToast(`Tenant "${t.name}" sekarang ${nextActive ? 'Aktif' : 'Nonaktif'}.`);
      await loadSuperadminData();
    };
    $('#confirmStepTitle').textContent = nextActive ? 'Aktifkan Tenant?' : 'Suspend Tenant?';
    $('#confirmStepBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(t.name)}</div>
      <p class="muted-text" style="margin:0;line-height:1.5">Yakin ingin ${actionText} akses tenant ini?</p>
    `;
    const okBtn = $('#btnConfirmStepOk');
    okBtn.textContent = nextActive ? 'Ya, Aktifkan' : 'Ya, Nonaktifkan';
    okBtn.className = nextActive ? 'btn-primary' : 'btn-danger-solid';
    openModal('confirmStepModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  function downloadJsonFile(payload, filename) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function adminBackupAllTenants() {
    if (!sb || !isSuperadmin) return;
    const btn = $('#btnAdminBackupAll');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Menyiapkan Backup...';
    const { data, error } = await sb.rpc('admin_backup_all');
    btn.disabled = false;
    btn.textContent = orig;
    if (error) {
      showToast('Gagal backup semua tenant: ' + error.message);
      return;
    }
    downloadJsonFile(data, `Backup_ALL_Tenants_Stokar_${todayISO()}.json`);
    showToast('Backup seluruh data tenant (.json) berhasil diunduh.');
  }

  async function adminBackupSingleTenant(tenantId) {
    if (!sb || !isSuperadmin || !tenantId) return;
    const t = saTenants.find((item) => item.id === tenantId);
    const btn = $('#btnSaDetailBackup');
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Menyiapkan...'; }
    const { data, error } = await sb.rpc('admin_backup_tenant', { p_tenant_id: tenantId });
    if (btn) { btn.disabled = false; btn.textContent = orig; }
    if (error) {
      showToast('Gagal backup tenant: ' + error.message);
      return;
    }
    const slug = safeFileSlug(t?.name || tenantId.slice(0, 8));
    downloadJsonFile(data, `Backup_Tenant_${slug}_${todayISO()}.json`);
    showToast(`Backup data tenant "${t?.name || ''}" berhasil diunduh.`);
  }

  function exportSuperadminCsv() {
    const lines = [
      ['NAMA TOKO', 'PEMILIK', 'EMAIL', 'PROVIDER', 'PAKET', 'STATUS', 'JATUH TEMPO', 'BULAN', 'PRODUK', 'TERJUAL', 'OMZET', 'TOTAL HPP', 'TGL DAFTAR', 'LOGIN TERAKHIR', 'CATATAN ADMIN']
    ];
    for (const t of saTenants) {
      lines.push([
        t.name, t.owner_name || '', t.owner_email || '', t.owner_provider || '',
        t.plan, t.is_active ? 'Aktif' : 'Nonaktif', t.plan_expires_at || '',
        t.month_count || 0, t.product_count || 0, t.total_laku || 0,
        t.total_omzet || 0, t.total_stor || 0,
        formatDateID(t.created_at), formatDateTimeID(t.owner_last_sign_in), t.admin_notes || ''
      ]);
    }
    const csv = '\uFEFF' + lines.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Tenants_Stokar_${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Daftar tenant (.csv) berhasil diunduh.');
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
      title: '2. Ringkasan Omzet, Stok, Laba & HPP',
      desc: 'Keempat kartu ini otomatis menghitung Omzet, Sisa Stok, Laba Bersih, dan HPP secara langsung setiap ada penjualan.'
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
      desc: 'Di tab Transaksi, penjualan dan HPP masuk otomatis. Klik Catat Transaksi untuk mencatat pemasukan lain atau pengeluaran operasional seperti plastik dan ongkir.'
    },
    {
      tab: 'recap',
      selector: () => (isOwnerRole() ? '#tab-recap .action-row' : '#monthlyChart'),
      title: '6. Rekap, Unduh Laporan & Tutup Buku',
      desc: 'Di tab Rekap, pantau grafik tren bulanan dan produk terlaris, unduh laporan Excel atau PDF, serta klik Mulai Bulan Baru saat pergantian bulan.'
    },
    {
      tab: 'dashboard',
      selector: '#btnAccountMenu',
      title: '7. Pengaturan Toko, Akun & Tutorial',
      desc: 'Klik ikon ini kapan saja untuk mengganti nama toko, mengelola User, menginstal aplikasi di HP, atau mengulang Tutorial ini.'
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
    $('#tourOverlay').classList.remove('hidden');
    positionTourStep();
  }

  function endInteractiveTour(triggerInstallSuggestion = false) {
    tourActive = false;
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
    const pad = isMobile ? 4 : 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const sTop = Math.max(4, rect.top - pad);
    const sLeft = Math.max(4, rect.left - pad);
    const sW = Math.min(vw - sLeft - 4, rect.width + pad * 2);
    const sH = Math.min(vh - sTop - 4, rect.height + pad * 2);

    spotlight.style.opacity = '1';
    spotlight.style.top = `${sTop}px`;
    spotlight.style.left = `${sLeft}px`;
    spotlight.style.width = `${sW}px`;
    spotlight.style.height = `${sH}px`;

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
      const goto = e.target.closest('[data-goto]');
      if (goto) { switchTab(goto.dataset.goto); return; }

      if (e.target.closest('[data-open-upgrade]')) { openUpgradeModal(); return; }

      const startCal = e.target.closest('[data-start-cal-month]');
      if (startCal) { openNewMonthModal(startCal.dataset.startCalMonth); return; }

      const dismissRem = e.target.closest('[data-dismiss-month-rem]');
      if (dismissRem) {
        try { sessionStorage.setItem(MONTH_REMINDER_DISMISS_KEY + dismissRem.dataset.dismissMonthRem, '1'); } catch { /* ignore */ }
        $('#newMonthBanner').classList.add('hidden');
        return;
      }

      if (e.target.closest('[data-filter-low]')) {
        $('#statusFilter').value = 'low';
        switchTab('stock');
        return;
      }

      if (e.target.closest('[data-goto-all-products]')) {
        $('#stockSearch').value = '';
        $('#categoryFilter').value = 'all';
        $('#statusFilter').value = 'all';
        switchTab('stock');
        return;
      }

      const confirmQtyBtn = e.target.closest('[data-confirm-qty]');
      if (confirmQtyBtn && pendingStepConfirm) {
        pendingStepConfirm.qty = Number(confirmQtyBtn.dataset.confirmQty) || 1;
        updateStepConfirmUI();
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

      const pickMonth = e.target.closest('[data-pick-month]');
      if (pickMonth) {
        state.activeMonth = pickMonth.dataset.pickMonth;
        renderAll(true);
        return;
      }

      // Super Admin click actions
      const saDetail = e.target.closest('[data-sa-detail]');
      if (saDetail) { openAdminDetailModal(saDetail.dataset.saDetail); return; }

      const saEdit = e.target.closest('[data-sa-edit]');
      if (saEdit) { openAdminEditModal(saEdit.dataset.saEdit); return; }

      const saToggle = e.target.closest('[data-sa-toggle]');
      if (saToggle) { toggleAdminTenantActive(saToggle.dataset.saToggle); return; }

      const saDel = e.target.closest('[data-sa-del]');
      if (saDel) { openAdminDeleteModal(saDel.dataset.saDel); return; }

      const saAddFor = e.target.closest('[data-sa-add-for]');
      if (saAddFor) { openAdminAddModal(saAddFor.dataset.saAddFor); return; }

      const saExtend = e.target.closest('[data-sa-extend]');
      if (saExtend) {
        const days = Number(saExtend.dataset.saExtend) || 30;
        const baseStr = $('#saEditExpires').value && $('#saEditExpires').value >= todayISO()
          ? $('#saEditExpires').value
          : todayISO();
        const d = new Date(baseStr + 'T00:00:00');
        d.setDate(d.getDate() + days);
        $('#saEditExpires').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        if (days === 30 || days === 365) $('#saEditPlan').value = 'pro';
        $('#saEditStatus').value = 'true';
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
        $('#confirmStepBody').innerHTML = `<p class="muted-text" style="margin:0;line-height:1.5">User ini tidak akan lagi memiliki akses untuk mengelola toko Anda.</p>`;
        const okBtn = $('#btnConfirmStepOk');
        okBtn.textContent = 'Ya, Hapus';
        okBtn.className = 'btn-danger-solid';
        openModal('confirmStepModal');
        setTimeout(() => okBtn.focus(), 30);
        return;
      }

      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) { closeModal(closeBtn.dataset.closeModal); return; }

      if (e.target.classList.contains('modal-backdrop')) e.target.classList.add('hidden');
    });

    // Theme & Sidebar toggles
    $('#btnThemeTop').addEventListener('click', toggleTheme);
    $('#btnThemeSidebar').addEventListener('click', toggleTheme);
    $('#btnThemeAuth').addEventListener('click', toggleTheme);
    $('#btnToggleSidebar').addEventListener('click', toggleSidebar);

    // Auth & Onboarding
    $('#btnGoogleLogin').addEventListener('click', handleGoogleLogin);
    $('#emailAuthForm').addEventListener('submit', handleEmailAuth);
    $('#onboardingForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('#onboardStoreName').value.trim();
      if (!name) return;
      bootstrapNewTenant(name);
    });
    $('#btnOnboardLogout').addEventListener('click', requestLogout);

    // Account modal
    $('#btnAccountMenu').addEventListener('click', openAccountModal);
    $('#storeSettingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      renameStore($('#settingStoreName').value);
    });
    $('#btnReplayTourFromAcc').addEventListener('click', () => {
      closeModal('accountModal');
      startInteractiveTour(true);
    });
    $('#btnNewMonthFromAcc').addEventListener('click', () => {
      closeModal('accountModal');
      openNewMonthModal();
    });
    $('#btnInstallPwaFromAcc').addEventListener('click', () => {
      closeModal('accountModal');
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
    window.addEventListener('resize', debounce(() => { if (tourActive) renderTourHighlight(); }, 80));
    window.addEventListener('orientationchange', () => { if (tourActive) setTimeout(renderTourHighlight, 140); });
    $('#btnOpenSuperadminFromAcc').addEventListener('click', () => {
      closeModal('accountModal');
      switchTab('superadmin');
    });
    $('#btnTopSuperadmin').addEventListener('click', () => switchTab('superadmin'));
    $('#btnLogout').addEventListener('click', requestLogout);
    $('#btnConfirmLogoutOk').addEventListener('click', handleLogout);

    // Super Admin controls & modals
    $('#btnAdminRefresh').addEventListener('click', loadSuperadminData);
    $('#btnAdminExportCsv').addEventListener('click', exportSuperadminCsv);
    $('#btnAdminBackupAll').addEventListener('click', adminBackupAllTenants);
    $('#btnAdminAddTenant').addEventListener('click', () => openAdminAddModal(''));
    $('#saSearch').addEventListener('input', debounce(renderSuperadmin, 90));
    $('#saFilter').addEventListener('change', renderSuperadmin);
    $$('[data-saview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        saViewMode = btn.dataset.saview;
        $$('[data-saview]').forEach((b) => b.classList.toggle('active', b === btn));
        renderSuperadmin();
      });
    });

    $('#adminAddTenantForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#btnSaAddSubmit');
      btn.disabled = true;
      const { error } = await sb.rpc('admin_create_tenant', {
        p_owner_email: $('#saAddEmail').value.trim(),
        p_name: $('#saAddName').value.trim(),
        p_plan: $('#saAddPlan').value,
        p_plan_expires_at: $('#saAddExpires').value || null,
        p_admin_notes: $('#saAddNotes').value.trim(),
        p_month_key: currentMonthKey()
      });
      btn.disabled = false;
      if (error) {
        showToast('Gagal menambah tenant: ' + error.message);
        return;
      }
      closeModal('adminAddTenantModal');
      showToast('Tenant baru berhasil dibuat!');
      await loadSuperadminData();
    });

    $('#adminEditTenantForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#btnSaEditSubmit');
      btn.disabled = true;
      const { error } = await sb.rpc('admin_update_tenant', {
        p_tenant_id: $('#saEditId').value,
        p_name: $('#saEditName').value.trim(),
        p_plan: $('#saEditPlan').value,
        p_is_active: $('#saEditStatus').value === 'true',
        p_plan_expires_at: $('#saEditExpires').value || null,
        p_admin_notes: $('#saEditNotes').value.trim()
      });
      btn.disabled = false;
      if (error) {
        showToast('Gagal menyimpan perubahan: ' + error.message);
        return;
      }
      closeModal('adminEditTenantModal');
      showToast('Profil & otoritas tenant diperbarui.');
      await loadSuperadminData();
    });

    $('#saDelConfirmInput').addEventListener('input', () => {
      const expected = ($('#saDelExpectedName').value || '').trim().toLowerCase();
      const typed = ($('#saDelConfirmInput').value || '').trim().toLowerCase();
      $('#btnSaDelSubmit').disabled = !expected || typed !== expected;
    });

    $('#adminDeleteTenantForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#btnSaDelSubmit');
      btn.disabled = true;
      const { error } = await sb.rpc('admin_delete_tenant', {
        p_tenant_id: $('#saDelId').value,
        p_confirm_name: $('#saDelConfirmInput').value.trim()
      });
      if (error) {
        btn.disabled = false;
        showToast('Gagal menghapus: ' + error.message);
        return;
      }
      closeModal('adminDeleteTenantModal');
      showToast('Tenant berhasil dihapus permanen.');
      await loadSuperadminData();
    });

    $('#btnSaDetailBackup').addEventListener('click', () => {
      if (saDetailTenantId) adminBackupSingleTenant(saDetailTenantId);
    });

    $('#btnSaDetailToEdit').addEventListener('click', () => {
      const tid = saDetailTenantId;
      closeModal('adminDetailTenantModal');
      if (tid) openAdminEditModal(tid);
    });

    // Upgrade ke Pro & Multi-Kasir events
    $('#btnUpgradeSidebar').addEventListener('click', () => openUpgradeModal());
    $('#btnUpgradeTop').addEventListener('click', () => openUpgradeModal());
    $('#btnUpgradeFromAcc').addEventListener('click', () => { closeModal('accountModal'); openUpgradeModal(); });
    $('#btnUpgradeFromStaff').addEventListener('click', () => { closeModal('accountModal'); openUpgradeModal('Multi kasir hingga 3 user (1 pemilik + 2 kasir) tersedia di Paket Pro.'); });
    $('#btnExpiredUpgrade').addEventListener('click', () => openUpgradeModal());
    $('#btnExpiredLogout').addEventListener('click', requestLogout);
    $('#btnExpiredSuperadmin').addEventListener('click', () => {
      showScreen('appShell');
      switchTab('superadmin');
    });
    $('#btnProceedUpgrade').addEventListener('click', proceedUpgradeRequest);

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
      showToast('Kasir berhasil ditambahkan!');
      await loadTenantMembers();
    });

    // Month dropdown
    $('#monthSelect').addEventListener('change', (e) => {
      state.activeMonth = e.target.value;
      renderAll();
    });

    // Search & Filters (debounced for silky mobile typing)
    $('#dashboardSearch').addEventListener('input', debounce(renderDashboard, 90));
    $('#stockSearch').addEventListener('input', debounce(renderStock, 90));
    $('#categoryFilter').addEventListener('change', renderStock);
    $('#statusFilter').addEventListener('change', renderStock);

    // Flush any pending optimistic sales updates if user switches tab/closes app
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPendingSoldUpdates();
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
        $$('[data-cffilter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderCashflow();
      });
    });

    // Confirm lightweight + / - sold change OR custom confirmation (Tandai Sudah Setor, Hapus Produk/Transaksi/User)
    $('#confirmStepBody').addEventListener('input', (e) => {
      if (e.target && e.target.id === 'confirmQtyInput' && pendingStepConfirm) {
        const val = parseInt(e.target.value, 10);
        if (!Number.isNaN(val) && val >= 1) {
          pendingStepConfirm.qty = Math.min(val, pendingStepConfirm.maxQty);
          updateStepConfirmUI();
        }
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
      const { productId, direction, qty } = pendingStepConfirm;
      pendingStepConfirm = null;
      closeModal('confirmStepModal');
      adjustSold(productId, direction * qty);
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
    $('#btnMarkStorPaid').addEventListener('click', requestToggleStorPaid);

    // Offline / Online live indicator
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);

    // New Month
    $('#btnStartNewMonth').addEventListener('click', () => openNewMonthModal());
    $('#btnNewMonthSidebar').addEventListener('click', () => openNewMonthModal());
    $('#newMonthForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const key = $('#newMonthInput').value;
      if (key) createNewMonth(key, $('#carryOverStock').checked);
    });

    // Export
    $('#btnExportCsv').addEventListener('click', exportExcel);
    $('#btnPrintRecap').addEventListener('click', exportPDF);

    document.addEventListener('keydown', (e) => {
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
      if (e.key === 'Escape') $$('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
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
        if (!state) showScreen('authScreen');
      }
    }, 10000);

    try {
      applyTheme(localStorage.getItem(THEME_KEY) || 'dark');
      applySidebarState(localStorage.getItem(SIDEBAR_KEY) === '1');
      updateOnlineStatus();
      bindEvents();
      initSupabaseClient();

      if (!sb) {
        clearTimeout(safetyTimer);
        setLoading(false);
        showScreen('authScreen');
        return;
      }

      const { data: { session } } = await sb.auth.getSession();
      if (session && session.user) {
        currentUser = session.user;
        await loadCloudWorkspace();
      } else {
        setLoading(false);
        showScreen('authScreen');
      }

      sb.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_IN' && session && session.user && (!currentUser || currentUser.id !== session.user.id)) {
          currentUser = session.user;
          await loadCloudWorkspace();
        } else if (event === 'SIGNED_OUT') {
          currentUser = null;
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
