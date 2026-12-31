/* ==========================================================================
   StokarS | Dedicated Super Admin Console Engine (No Store Management)
   Authorized Super Admins: yathufustd@gmail.com & wildan.rizkyhrp@gmail.com
   ========================================================================== */

(() => {
  'use strict';

  const THEME_KEY = 'stokar_theme_v2';
  const SIDEBAR_KEY = 'stokars_sidebar_collapsed_v1';
  const CACHE_KEY = 'stokars_cache_v1_';

  let sb = null;
  let currentUser = null;
  let isSuperadmin = false;
  let activeTab = 'tenants'; // 'tenants' | 'users' | 'backup'
  let saTenants = [];
  let saUsers = [];
  let saDetailTenantId = null;
  let pendingConfirmFn = null;
  let deferredInstallPrompt = null;
  let toastTimer = null;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  function debounce(fn, wait = 90) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), wait);
    };
  }

  function todayISO() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  function currentMonthKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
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

  function applySmartCandidates(el, candidates) {
    if (!el || !candidates.length) return;
    const full = candidates[0];
    el.textContent = full;
    if (el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth) {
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
    el.dataset.smartPrefix = prefix;
    applySmartCandidates(el, buildRpCandidates(num, prefix));
  }

  function refitSmartNumbers() {
    $$('[data-smart-num]').forEach((el) => {
      if (el.clientWidth <= 0) return;
      applySmartCandidates(el, buildRpCandidates(Number(el.dataset.smartNum) || 0, el.dataset.smartPrefix || ''));
    });
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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

  function safeFileSlug(str) {
    return String(str || 'StokarS')
      .trim()
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'StokarS';
  }

  function isTenantExpired(t) {
    if (!t.plan_expires_at) return false;
    return t.plan_expires_at < todayISO();
  }

  // ================= UI HELPERS =================
  function setLoading(show, text = 'Memuat StokarS...') {
    $('#loadingText').textContent = text;
    $('#loadingOverlay').classList.toggle('hidden', !show);
  }

  function showScreen(id) {
    ['saAuthScreen', 'saDeniedScreen', 'saAppShell'].forEach((sid) => {
      $(`#${sid}`).classList.toggle('hidden', sid !== id);
    });
  }

  function setAuthNotice(msg) {
    const el = $('#saAuthNotice');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function showToast(message) {
    const el = $('#toast');
    el.innerHTML = `<span>${escHtml(message)}</span>`;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  function openModal(id) { $(`#${id}`).classList.remove('hidden'); }
  function closeModal(id) { $(`#${id}`).classList.add('hidden'); }

  function updateOnlineStatus() {
    const el = $('#offlineBanner');
    if (!el) return;
    el.classList.toggle('hidden', navigator.onLine !== false);
  }

  // ================= THEME & SIDEBAR =================
  const SUN_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
  const MOON_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(THEME_KEY, t);
    $$('.theme-icon-slot').forEach((el) => {
      el.innerHTML = t === 'dark' ? SUN_SVG : MOON_SVG;
    });
    $$('.theme-label-text').forEach((el) => {
      el.textContent = t === 'dark' ? 'Tema Terang' : 'Tema Gelap';
    });
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#050507' : '#FFFFFF');
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  }

  function applySidebarState(collapsed) {
    const shell = $('#saAppShell');
    if (!shell) return;
    shell.classList.toggle('sidebar-collapsed', Boolean(collapsed));
    try { localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0'); } catch { /* ignore */ }
  }

  function toggleSidebar() {
    const shell = $('#saAppShell');
    if (!shell) return;
    applySidebarState(!shell.classList.contains('sidebar-collapsed'));
    requestAnimationFrame(refitSmartNumbers);
    setTimeout(refitSmartNumbers, 220);
  }

  // ================= SUPABASE INIT & AUTH =================
  function initSupabaseClient() {
    try { localStorage.removeItem('sb-yerfedvcymqjhywrxcbc-auth-token'); } catch { /* ignore */ }
    const cfg = window.YSTD_CONFIG || {};
    const url = (cfg.SUPABASE_URL || '').trim();
    const key = (cfg.SUPABASE_PUBLISHABLE_KEY || '').trim();
    if (!url || !key || !window.supabase) return false;
    sb = window.supabase.createClient(url, key, {
      auth: {
        storageKey: 'stokars_superadmin_auth_v1',
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    });
    return true;
  }

  async function handleGoogleLogin() {
    if (!sb) {
      setAuthNotice('Konfigurasi Supabase belum tersedia.');
      return;
    }
    setAuthNotice('');
    const redirectUrl = `${window.location.origin}/superadmin`;
    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: redirectUrl,
        queryParams: { prompt: 'select_account' }
      }
    });
    if (error) setAuthNotice('Gagal login Google: ' + error.message);
  }

  async function handleEmailAuth(e) {
    e.preventDefault();
    if (!sb) {
      setAuthNotice('Konfigurasi Supabase belum tersedia.');
      return;
    }
    const email = $('#saAuthEmail').value.trim();
    const password = $('#saAuthPassword').value;
    if (!email || !password) return;

    const btn = $('#btnSaEmailSubmit');
    btn.disabled = true;
    setAuthNotice('');
    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      currentUser = data.user;
      await verifyAndLoadSuperadmin();
    } catch (err) {
      setAuthNotice(err.message || 'Gagal masuk. Periksa email dan kata sandi Anda.');
    } finally {
      btn.disabled = false;
    }
  }

  function requestLogout() {
    closeModal('saAccountModal');
    pendingConfirmFn = handleLogout;
    $('#saConfirmTitle').textContent = 'Konfirmasi Logout';
    $('#saConfirmBody').innerHTML = `<p class="muted-text" style="margin:0;line-height:1.5">Keluar dari akun Super Admin <strong style="color:var(--text)">${escHtml(currentUser?.email || '')}</strong>?</p>`;
    const okBtn = $('#btnSaConfirmOk');
    okBtn.textContent = 'Ya, Logout';
    okBtn.className = 'btn-danger-solid';
    openModal('saConfirmModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  async function handleLogout() {
    closeModal('saConfirmModal');
    closeModal('saAccountModal');
    try {
      if (currentUser) sessionStorage.removeItem(CACHE_KEY + currentUser.id);
    } catch { /* ignore */ }
    if (sb) await sb.auth.signOut({ scope: 'local' });
    currentUser = null;
    isSuperadmin = false;
    saTenants = [];
    saUsers = [];
    showScreen('saAuthScreen');
  }

  // ================= SUPER ADMIN DATA LOADING =================
  async function verifyAndLoadSuperadmin() {
    if (!sb || !currentUser) {
      setLoading(false);
      showScreen('saAuthScreen');
      return;
    }

    // Instant paint from session cache if available
    let usedCache = false;
    try {
      const raw = sessionStorage.getItem(CACHE_KEY + currentUser.id);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached && cached.isSuperadmin) {
          isSuperadmin = true;
          saTenants = cached.tenants || [];
          saUsers = cached.users || [];
          usedCache = true;
          setLoading(false);
          showScreen('saAppShell');
          renderAll();
        }
      }
    } catch { /* ignore */ }

    if (!usedCache) setLoading(true, 'Memverifikasi akses Super Admin...');

    try {
      const { data: ok, error: chkErr } = await sb.rpc('admin_check');
      isSuperadmin = !chkErr && Boolean(ok);

      if (!isSuperadmin) {
        setLoading(false);
        $('#saDeniedDesc').innerHTML = `Akun <strong style="color:var(--text)">${escHtml(currentUser.email || '-')}</strong> tidak terdaftar sebagai Super Admin StokarS.`;
        showScreen('saDeniedScreen');
        return;
      }

      await loadSuperadminData(!usedCache);
      setLoading(false);
      showScreen('saAppShell');
    } catch (err) {
      console.error('verifyAndLoadSuperadmin error:', err);
      setLoading(false);
      if (!usedCache) {
        showScreen('saAuthScreen');
        setAuthNotice('Gagal terhubung ke server. Silakan muat ulang halaman.');
      }
    }
  }

  async function loadSuperadminData(showSpinner = false) {
    if (!sb || !isSuperadmin) return;
    if (showSpinner) setLoading(true, 'Memuat data tenant...');
    const [tenantsRes, usersRes] = await Promise.all([
      sb.rpc('admin_list_tenants'),
      sb.rpc('admin_list_users')
    ]);
    if (showSpinner) setLoading(false);

    if (tenantsRes.error) {
      showToast('Gagal memuat data Super Admin: ' + tenantsRes.error.message);
      return;
    }

    saTenants = tenantsRes.data || [];
    saUsers = usersRes.data || [];

    try {
      sessionStorage.setItem(CACHE_KEY + currentUser.id, JSON.stringify({
        isSuperadmin: true,
        tenants: saTenants,
        users: saUsers
      }));
    } catch { /* ignore */ }

    const dl = $('#saUserEmailList');
    if (dl) {
      dl.innerHTML = saUsers.map((u) => `<option value="${escHtml(u.email)}">${escHtml(u.full_name || u.email)}</option>`).join('');
    }
    renderAll();
  }

  // ================= NAVIGATION & RENDERING =================
  function switchTab(tab) {
    activeTab = tab;
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `satab-${tab}`));
    $$('[data-satab]').forEach((b) => b.classList.toggle('active', b.dataset.satab === tab));
    renderActiveTab();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function renderAll() {
    renderKpis();
    renderActiveTab();
  }

  function renderActiveTab() {
    if (activeTab === 'tenants') renderTenantsList();
    else if (activeTab === 'users') renderUsersTable();
  }

  function renderKpis() {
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
    setSmartRp($('#saTotalOmzet'), totalOmzet);
    setSmartRp($('#saTotalStor'), totalStor, 'Total Modal ');
  }

  function renderTenantsList() {
    const listEl = $('#saTenantsList');
    const q = ($('#saSearch').value || '').trim().toLowerCase();
    const filter = $('#saFilter').value;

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
            <div style="min-width:0"><span class="pm-label">Omzet</span><span class="pm-val text-green" data-smart-num="${Math.round(Number(t.total_omzet || 0))}" data-smart-prefix="">${formatRp(t.total_omzet || 0)}</span></div>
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
    refitSmartNumbers();
  }

  function renderUsersTable() {
    const q = ($('#saUserSearch').value || '').trim().toLowerCase();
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
          <button type="button" class="btn-secondary small" data-sa-add-for="${escHtml(u.email || '')}">+ Buat Usaha</button>
        </td>
      </tr>
    `).join('');
  }

  // ================= MODALS & ACTIONS =================
  function openAccountModal() {
    $('#saAccEmailLabel').textContent = currentUser?.email || '-';
    openModal('saAccountModal');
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
      <div class="recap-dl-row"><dt>Nama Usaha</dt><dd>${escHtml(t.name)}</dd></div>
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
      <div class="recap-dl-row"><dt>Total Modal</dt><dd>${formatRp(t.total_stor || 0)}</dd></div>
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
      Seluruh data <strong>${t.month_count || 0} bulan</strong> dan <strong>${t.product_count || 0} produk</strong> milik usaha ini akan terhapus permanen dan <strong>tidak dapat dikembalikan</strong>.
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

    pendingConfirmFn = async () => {
      const { error } = await sb.rpc('admin_update_tenant', {
        p_tenant_id: t.id,
        p_name: t.name,
        p_plan: t.plan,
        p_is_active: nextActive,
        p_plan_expires_at: t.plan_expires_at || null,
        p_admin_notes: t.admin_notes || ''
      });
      if (error) {
        showToast('Gagal mengubah status: ' + error.message);
        return;
      }
      showToast(`Tenant "${t.name}" sekarang ${nextActive ? 'Aktif' : 'Nonaktif'}.`);
      await loadSuperadminData();
    };
    $('#saConfirmTitle').textContent = nextActive ? 'Aktifkan Tenant?' : 'Suspend Tenant?';
    $('#saConfirmBody').innerHTML = `
      <div class="confirm-prod-name">${escHtml(t.name)}</div>
      <p class="muted-text" style="margin:0;line-height:1.5">Yakin ingin ${actionText} akses tenant ini?</p>
    `;
    const okBtn = $('#btnSaConfirmOk');
    okBtn.textContent = nextActive ? 'Ya, Aktifkan' : 'Ya, Nonaktifkan';
    okBtn.className = nextActive ? 'btn-primary' : 'btn-danger-solid';
    openModal('saConfirmModal');
    setTimeout(() => okBtn.focus(), 30);
  }

  // ================= BACKUP & EXPORT =================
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
    downloadJsonFile(data, `Backup_ALL_Tenants_StokarS_${todayISO()}.json`);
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
      ['NAMA USAHA', 'PEMILIK', 'EMAIL', 'PROVIDER', 'PAKET', 'STATUS', 'JATUH TEMPO', 'BULAN', 'PRODUK', 'TERJUAL', 'OMZET', 'TOTAL MODAL', 'TGL DAFTAR', 'LOGIN TERAKHIR', 'CATATAN ADMIN']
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
    a.download = `Tenants_StokarS_${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Daftar tenant (.csv) berhasil diunduh.');
  }

  // ================= PWA INSTALL (StokarS) =================
  function isAppInstalled() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function isIOSDevice() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  }

  function openInstallModal() {
    closeModal('saAccountModal');
    const manualBox = $('#saInstallPwaManualSteps');
    const installBtn = $('#btnConfirmInstallStokarS');

    if (isAppInstalled()) {
      manualBox.innerHTML = 'Aplikasi <strong>StokarS</strong> sudah terpasang di perangkat Anda.';
      manualBox.classList.remove('hidden');
      installBtn.classList.add('hidden');
    } else if (deferredInstallPrompt) {
      manualBox.classList.add('hidden');
      installBtn.classList.remove('hidden');
    } else if (isIOSDevice()) {
      manualBox.innerHTML = '<strong>Cara instal StokarS di iPhone / iPad (Safari):</strong><br/>1. Ketuk ikon <strong>Bagikan (Share)</strong> di bawah layar.<br/>2. Pilih <strong>Tambahkan ke Layar Utama (Add to Home Screen)</strong>.<br/>3. Pastikan nama aplikasi <strong>StokarS</strong> lalu ketuk <strong>Tambah</strong>.';
      manualBox.classList.remove('hidden');
      installBtn.classList.add('hidden');
    } else {
      manualBox.innerHTML = '<strong>Cara instal StokarS di Android / Chrome:</strong><br/>1. Ketuk ikon menu <strong>titik tiga</strong> di pojok kanan atas browser.<br/>2. Pilih <strong>Instal aplikasi</strong> atau <strong>Tambahkan ke layar utama</strong>.<br/>3. Konfirmasi instalasi <strong>StokarS</strong>.';
      manualBox.classList.remove('hidden');
      installBtn.classList.add('hidden');
    }
    openModal('saInstallPwaModal');
  }

  async function triggerNativeInstall() {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const res = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    closeModal('saInstallPwaModal');
    if (res && res.outcome === 'accepted') {
      showToast('StokarS sedang dipasang ke layar utama Anda.');
    }
  }

  // ================= EVENTS =================
  function bindEvents() {
    document.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('[data-satab]');
      if (tabBtn) { switchTab(tabBtn.dataset.satab); return; }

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

      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) { closeModal(closeBtn.dataset.closeModal); return; }

      if (e.target.classList.contains('modal-backdrop')) e.target.classList.add('hidden');
    });

    // Theme (inside Profile) & Sidebar
    $('#btnThemeProfile').addEventListener('click', toggleTheme);
    $('#btnToggleSidebar').addEventListener('click', toggleSidebar);

    // Auth
    $('#btnSaGoogleLogin').addEventListener('click', handleGoogleLogin);
    $('#saEmailAuthForm').addEventListener('submit', handleEmailAuth);
    $('#btnDeniedLogout').addEventListener('click', handleLogout);

    // Account & PWA
    $('#btnSaAccountMenu').addEventListener('click', openAccountModal);
    $('#btnInstallStokarS').addEventListener('click', openInstallModal);
    $('#btnConfirmInstallStokarS').addEventListener('click', triggerNativeInstall);
    $('#btnSaLogout').addEventListener('click', requestLogout);

    // Confirm Modal OK
    $('#btnSaConfirmOk').addEventListener('click', () => {
      const fn = pendingConfirmFn;
      pendingConfirmFn = null;
      closeModal('saConfirmModal');
      if (fn) fn();
    });

    // Super Admin Controls
    $('#btnAdminRefresh').addEventListener('click', () => loadSuperadminData(true));
    $('#btnAdminRefreshTop').addEventListener('click', () => loadSuperadminData(true));
    $('#btnAdminAddTenant').addEventListener('click', () => openAdminAddModal(''));
    $('#btnAdminAddSidebar').addEventListener('click', () => openAdminAddModal(''));
    $('#btnAdminBackupAll').addEventListener('click', adminBackupAllTenants);
    $('#btnAdminExportCsv').addEventListener('click', exportSuperadminCsv);

    $('#saSearch').addEventListener('input', debounce(renderTenantsList, 90));
    $('#saFilter').addEventListener('change', renderTenantsList);
    $('#saUserSearch').addEventListener('input', debounce(renderUsersTable, 90));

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

    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);
    window.addEventListener('resize', debounce(refitSmartNumbers, 80));

    document.addEventListener('keydown', (e) => {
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
    const safetyTimer = setTimeout(() => {
      if (!$('#loadingOverlay').classList.contains('hidden')) {
        setLoading(false);
        if (!isSuperadmin) showScreen('saAuthScreen');
      }
    }, 10000);

    try {
      applyTheme(localStorage.getItem(THEME_KEY) || 'light');
      applySidebarState(localStorage.getItem(SIDEBAR_KEY) === '1');
      updateOnlineStatus();
      bindEvents();
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => refitSmartNumbers()).catch(() => {});
      }
      initSupabaseClient();

      if (!sb) {
        clearTimeout(safetyTimer);
        setLoading(false);
        showScreen('saAuthScreen');
        return;
      }

      const { data: { session } } = await sb.auth.getSession();
      if (session && session.user) {
        currentUser = session.user;
        await verifyAndLoadSuperadmin();
      } else {
        setLoading(false);
        showScreen('saAuthScreen');
      }

      sb.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_IN' && session && session.user && (!currentUser || currentUser.id !== session.user.id)) {
          currentUser = session.user;
          await verifyAndLoadSuperadmin();
        } else if (event === 'SIGNED_OUT') {
          currentUser = null;
          isSuperadmin = false;
          showScreen('saAuthScreen');
        }
      });
    } catch (err) {
      console.error('StokarS init error:', err);
      setLoading(false);
      showScreen('saAuthScreen');
      setAuthNotice('Terjadi kendala saat memuat StokarS. Silakan muat ulang halaman.');
    } finally {
      clearTimeout(safetyTimer);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
