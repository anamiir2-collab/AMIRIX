/* =========================================================================
   cloud.js — AMIRIX cloud layer v1
   -------------------------------------------------------------------------
   Job: keep the local IndexedDB database (the one the UI already reads and
   writes) in step with the shared Postgres database, without changing how
   any screen works.

   Shape of the thing:
     - the local database stays the source of truth for the UI, so the app
       keeps working with no internet, exactly as today;
     - every local write drops a row into a small "outbox" store in the same
       IndexedDB transaction (that part lives in database.js);
     - push() drains the outbox to Supabase;
     - pull() asks Supabase for rows changed since the last cursor and
       applies them locally, skipping any record that still has a pending
       local change (local wins until it is pushed);
     - a loop runs on a timer, when the browser comes back online, when the
       tab becomes visible again, and shortly after a local write.

   Auth: email + password against Supabase Auth, token refresh, and the
   person's role read from public.amirix_profiles. No external library.

   Requires (added by the database.js patch):
     DB.outboxList(limit), DB.outboxRemove(ids), DB.outboxCount(),
     DB.applyRemote(store, rows), DB.deleteLocalBySid(store, sid)
   ========================================================================= */
(function (global) {
  'use strict';

  const CFG = (global.AMIRIX_CLOUD && global.AMIRIX_CLOUD.url && global.AMIRIX_CLOUD.key)
    ? global.AMIRIX_CLOUD : null;

  const LS_SESSION = 'amirix.cloud.session';
  const LS_PROFILE = 'amirix.cloud.profile';
  const CURSOR_KEY = (store) => 'syncCursor:' + store;

  const POLL_MS = (CFG && Number(CFG.pollMs)) || 45000;
  const PUSH_BATCH = 40;
  const PULL_LIMIT = 300;
  const WRITE_DEBOUNCE_MS = 4000;

  /* every store that is replicated. Order matters only for readability. */
  const STORES = [
    'products', 'transactions', 'rolls', 'reels', 'permits', 'customers',
    'suppliers', 'purchases', 'receives', 'supreturns', 'qualityissues',
    'audit', 'settings'
  ];

  /* v80 (from reviewed PR #1, fixed): warehouse accounts only synchronize the
     operational data their RLS policies permit. Raw transactions are never
     downloaded to keeper devices; their stock comes from the protected
     aggregate RPC (amirix_stock_balances) below. */
  const storesForRole = () => state.role === 'warehouse'
    ? ['products', 'permits', 'settings']
    : STORES.slice();
  const canPushStore = (store) => state.role === 'warehouse'
    ? store === 'permits'
    : STORES.indexOf(store) !== -1;

  /* settings keys that belong to one device and must never be replicated */
  const LOCAL_SETTING_KEYS = new Set(['session', 'cloudConfig', 'lastImport']);
  const isLocalSetting = (key) => LOCAL_SETTING_KEYS.has(key) || String(key).indexOf('syncCursor:') === 0;

  const state = {
    configured: !!CFG,
    signedIn: false,
    role: null,
    email: null,
    fullName: null,
    syncing: false,
    lastSync: null,
    pending: 0,
    error: null
  };

  let session = null;
  let timer = null;
  let writeTimer = null;
  let syncInFlight = null;
  /* v80: حلقة أخطاء المزامنة الأخيرة — تُعرض في شريحة المزامنة وشاشة الترحيل
     وتُحفظ في إعدادات قاعدة البيانات المحلية فقط (بلا أسرار ولا بيانات تشغيل) */
  const ERROR_LOG_MAX = 30;
  let errorLog = [];
  function pushError(message) {
    if (!message || message === 'offline') return;
    errorLog.unshift({ at: new Date().toISOString(), message: String(message).slice(0, 300) });
    if (errorLog.length > ERROR_LOG_MAX) errorLog.length = ERROR_LOG_MAX;
    try { global.DB.setSetting('syncErrorLog', errorLog); } catch (e) { /* لا حاجة لإيقاف المزامنة */ }
  }

  /* ---------------------------------------------------------------- state */
  function emit() {
    try {
      global.dispatchEvent(new CustomEvent('amirix-cloud-status', { detail: status() }));
    } catch (e) { /* older browsers: ignore */ }
  }
  function status() {
    return Object.assign({}, state, { pending: state.pending });
  }

  function loadStored() {
    try { session = JSON.parse(global.localStorage.getItem(LS_SESSION) || 'null'); } catch (e) { session = null; }
    let profile = null;
    try { profile = JSON.parse(global.localStorage.getItem(LS_PROFILE) || 'null'); } catch (e) { profile = null; }
    /* v80 (PR#1 fix): cached profiles of inactive/unknown roles never restore
       a signed-in state — the gate asks again and the cloud decides. */
    if (session && profile && profile.active !== false && ['admin', 'warehouse'].indexOf(profile.role) !== -1) {
      state.signedIn = true;
      state.role = profile.role;
      state.email = profile.email || session.email || null;
      state.fullName = profile.full_name || profile.fullName || state.email;
      if (global.PERM && global.PERM.setProfile) global.PERM.setProfile({
        role: state.role, email: state.email, fullName: state.fullName,
        userId: session.user_id, active: true
      });
    } else if (session || profile) {
      saveSession(null);
      saveProfile(null);
    }
  }
  function saveSession(next) {
    session = next;
    try {
      if (next) global.localStorage.setItem(LS_SESSION, JSON.stringify(next));
      else global.localStorage.removeItem(LS_SESSION);
    } catch (e) { /* private mode: session lives for this tab only */ }
  }
  function saveProfile(profile) {
    try {
      if (profile) global.localStorage.setItem(LS_PROFILE, JSON.stringify(profile));
      else global.localStorage.removeItem(LS_PROFILE);
    } catch (e) { /* ignore */ }
  }

  /* ----------------------------------------------------------------- http */
  async function authCall(path, body) {
    const res = await fetch(CFG.url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: CFG.key },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.error_description || data.msg || data.message || ('HTTP ' + res.status);
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function rest(path, opts) {
    opts = opts || {};
    let token = await accessToken();
    const run = (t) => fetch(CFG.url + '/rest/v1/' + path, {
      method: opts.method || 'GET',
      headers: Object.assign({
        apikey: CFG.key,
        Authorization: 'Bearer ' + t,
        'Content-Type': 'application/json'
      }, opts.headers || {}),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    let res = await run(token);
    if (res.status === 401) {           /* token expired mid-flight */
      await refreshSession();
      token = await accessToken();
      res = await run(token);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.hint || data.details)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }

  /* ----------------------------------------------------------------- auth */
  async function accessToken() {
    if (!session || !session.access_token) throw new Error('not signed in');
    if (!session.expires_at || session.expires_at - 60000 < Date.now()) await refreshSession();
    return session.access_token;
  }

  async function refreshSession() {
    if (!session || !session.refresh_token) throw new Error('no refresh token');
    const d = await authCall('/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh_token });
    saveSession({
      access_token: d.access_token,
      refresh_token: d.refresh_token || session.refresh_token,
      expires_at: Date.now() + (Number(d.expires_in) || 3600) * 1000,
      user_id: (d.user && d.user.id) || session.user_id,
      email: (d.user && d.user.email) || session.email
    });
    return session;
  }

  async function loadProfile() {
    if (!session || !session.user_id) throw new Error('no user');
    const rows = await rest('amirix_profiles?select=role,email,full_name,active&user_id=eq.' + encodeURIComponent(session.user_id));
    const row = rows && rows[0];
    if (!row || row.active === false || ['admin', 'warehouse'].indexOf(row.role) === -1) {
      const err = new Error(row ? 'account is not active' : 'no profile for this login');
      err.code = 'NO_PROFILE';
      throw err;
    }
    saveProfile({ role: row.role, email: row.email, full_name: row.full_name });
    state.role = row.role;
    state.email = row.email;
    state.fullName = row.full_name || row.email;
    state.signedIn = true;
    return row.role;
  }

  async function signIn(email, password) {
    const d = await authCall('/auth/v1/token?grant_type=password', { email: email, password: password });
    saveSession({
      access_token: d.access_token,
      refresh_token: d.refresh_token,
      expires_at: Date.now() + (Number(d.expires_in) || 3600) * 1000,
      user_id: d.user && d.user.id,
      email: (d.user && d.user.email) || email
    });
    const role = await loadProfile();
    emit();
    return role;
  }

  function signOut() {
    saveSession(null);
    saveProfile(null);
    state.signedIn = false;
    state.role = null;
    state.email = null;
    state.fullName = null;
    if (timer) { clearInterval(timer); timer = null; }
    emit();
    if (global.PERM && global.PERM.setProfile) global.PERM.setProfile(null);
  }

  /* ------------------------------------------------------------- mapping */
  const int = (v) => {
    const n = parseInt(String(v == null ? '' : v).trim(), 10);
    return Number.isFinite(n) ? n : null;
  };
  const dateOnly = (v) => {
    const s = String(v == null ? '' : v).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  };
  const norm = (v) => String(v == null ? '' : v).trim().toLowerCase() || null;

  /* columns the database uses to enforce uniqueness and to sort */
  const TYPED = {
    products: (r) => ({ combo: r.combo || null }),
    transactions: (r) => ({ doc_date: dateOnly(r.date), permit_no: int(r.permitNo), fingerprint: r.fingerprint || null }),
    rolls: (r) => ({ roll_no: int(r.rollNo) }),
    reels: (r) => ({ roll_no: int(r.rollNo), reel_no: int(r.reelNo) }),
    permits: (r) => ({ permit_no: int(r.permitNo), cls: r.cls || null, status: r.status || null, doc_date: dateOnly(r.date) }),
    customers: (r) => ({ name_key: norm(r.name) }),
    suppliers: (r) => ({ code: r.code || null, name_key: norm(r.nameKey || r.name) }),
    purchases: (r) => ({ seq: int(r.seq) }),
    supreturns: (r) => ({ seq: int(r.seq) }),
    settings: (r) => ({})
  };

  function tableFor(store) {
    return 'amirix_' + store;
  }

  /* local numeric ids are device-specific, so relationships that use them
     are translated to the record's stable sid before leaving the device and
     back again on arrival. Only the two purchase-side references need it. */
  async function remapOut(store, record) {
    const out = Object.assign({}, record);
    if ((store === 'purchases' || store === 'supreturns') && record.supplierId != null) {
      try {
        const sup = await global.DB.get('suppliers', Number(record.supplierId));
        if (sup && sup.sid) out.__supplier_sid = sup.sid;
      } catch (e) { /* keep going without the reference */ }
    }
    return out;
  }

  async function remapIn(store, row) {
    const rec = Object.assign({}, row.payload || {});
    rec.sid = row.sid;
    rec.updatedAt = row.updated_at;
    if ((store === 'purchases' || store === 'supreturns') && row.supplier_sid) {
      try {
        const local = await global.DB.getBySid('suppliers', row.supplier_sid);
        if (local) rec.supplierId = local.id;
      } catch (e) { /* leave whatever came in the payload */ }
    }
    return rec;
  }

  function buildRow(store, record, entry) {
    const typed = (TYPED[store] || (() => ({})))(record || {});
    /* v80 (PR#1): audit rows are append-only facts with their own timestamp
       column; settings replicate by their stable key, not a random sid. */
    if (store === 'audit') {
      return { sid: entry.sid, payload: record || {}, at: entry.at || (record && record.at) || new Date().toISOString() };
    }
    if (store === 'settings') {
      return {
        key: record && record.key != null ? String(record.key) : entry.sid,
        value: record ? record.value : null,
        updated_at: entry.at || new Date().toISOString()
      };
    }
    const row = Object.assign({
      sid: entry.sid,
      payload: record || {},
      updated_at: entry.at || new Date().toISOString(),
      deleted: false
    }, typed);
    if (store === 'purchases' || store === 'supreturns') {
      row.supplier_sid = (record && record.__supplier_sid) || null;
    }
    return row;
  }

  /* ------------------------------------------------------------- pushing */
  async function push() {
    if (!global.DB || !global.DB.outboxList) return 0;
    /* v80: every queued entry is filtered by what this role may replicate —
       a keeper device keeps its non-permitted outbox rows pending offline
       instead of pushing them (they drain if an admin signs in later). */
    const queued = await global.DB.outboxList(state.role === 'warehouse' ? 2000 : PUSH_BATCH);
    const entries = (queued || []).filter((entry) => canPushStore(entry.store)).slice(0, PUSH_BATCH);
    if (!entries.length) return 0;

    const done = [];
    for (const entry of entries) {
      try {
        if (entry.store === 'settings') {
          const settingKey = (entry.payload && entry.payload.key != null) ? String(entry.payload.key) : String(entry.sid);
          if (isLocalSetting(settingKey)) { done.push(entry.id); continue; }
        }

        if (entry.op === 'delete') {
          if (entry.store === 'settings') {
            await rest(tableFor('settings') + '?key=eq.' + encodeURIComponent(entry.sid), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
          } else if (entry.store === 'audit') {
            await rest(tableFor('audit') + '?sid=eq.' + encodeURIComponent(entry.sid), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
          } else {
            await rest(tableFor(entry.store) + '?sid=eq.' + encodeURIComponent(entry.sid), {
              method: 'PATCH',
              body: { deleted: true, updated_at: entry.at || new Date().toISOString() },
              headers: { Prefer: 'return=minimal' }
            });
          }
        } else {
          let record = entry.payload || null;
          if (!record && global.DB.getBySid) record = await global.DB.getBySid(entry.store, entry.sid);
          if (!record) { done.push(entry.id); continue; }   /* record is gone, nothing to send */
          record = await remapOut(entry.store, record);
          const row = buildRow(entry.store, record, entry);
          const conflict = entry.store === 'settings' ? 'key' : 'sid';
          await rest(tableFor(entry.store) + '?on_conflict=' + conflict, {
            method: 'POST',
            body: [row],
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }
          });
        }
        done.push(entry.id);
      } catch (err) {
        /* Stop the drain on the first real failure: the queue is ordered, and
           skipping ahead could apply a newer value before an older one. */
        state.error = err.message || String(err);
        if (err.code === '23505') state.error = 'DUPLICATE_NUMBER';
        break;
      }
    }
    if (done.length) await global.DB.outboxRemove(done);
    return done.length;
  }

  /* ------------------------------------------------------------- pulling */
  async function pullStore(store) {
    const cursor = await global.DB.getSetting(CURSOR_KEY(store), '1970-01-01T00:00:00.000Z');
    const select = store === 'settings'
      ? 'select=key,value,updated_at'
      : store === 'audit'
        ? 'select=sid,payload,at'
        : (store === 'purchases' || store === 'supreturns')
          ? 'select=sid,payload,updated_at,deleted,supplier_sid'
          : 'select=sid,payload,updated_at,deleted';
    const orderCol = store === 'audit' ? 'at' : 'updated_at';
    const rows = await rest(tableFor(store) + '?' + select + '&' + orderCol + '=gt.' + encodeURIComponent(cursor) +
      '&order=' + orderCol + '.asc&limit=' + PULL_LIMIT);
    if (!rows || !rows.length) return 0;

    let last = cursor;
    const pending = new Set(((await global.DB.outboxList(2000)) || []).map((e) => e.id));
    const incoming = [];
    for (const row of rows) {
      if (row[orderCol]) last = row[orderCol];
      const sid = store === 'settings' ? String(row.key) : row.sid;
      if (store === 'settings' && isLocalSetting(sid)) continue;
      if (pending.has(store + '|' + sid)) continue;   /* local change has not been pushed yet */
      incoming.push(row);
    }
    if (incoming.length) {
      const items = [];
      for (const row of incoming) {
        if (store === 'settings') {
          items.push({
            key: String(row.key),
            record: { key: String(row.key), value: row.value },
            updated_at: row.updated_at
          });
        } else if (row.deleted) {
          items.push({ sid: row.sid, deleted: true });
        } else {
          items.push({ sid: row.sid, record: await remapIn(store, row) });
        }
      }
      await global.DB.applyRemote(store, items);
    }
    await global.DB.setSetting(CURSOR_KEY(store), last);
    return rows.length;
  }

  /* v80 (PR#1): keeper devices hold no raw transactions — the warehouse
     balances come from the SECURITY DEFINER aggregate RPC instead, stored
     in the local stockview store that the inventory screen reads. */
  async function pullStockView() {
    const rows = await rest('rpc/amirix_stock_balances', { method: 'POST', body: {} });
    const stamp = new Date().toISOString();
    const items = (rows || []).map((r) => ({
      record: {
        key: [r.quality || '', r.gsm || '', r.size || ''].join('|'),
        quality: r.quality, gsm: r.gsm, size: r.size,
        add: Number(r.add_qty) || 0,
        out: Number(r.out_qty) || 0,
        net: (Number(r.add_qty) || 0) - (Number(r.out_qty) || 0),
        updatedAt: stamp
      }
    }));
    await global.DB.clear('stockview');
    if (items.length) await global.DB.applyRemote('stockview', items);
    return items.length;
  }

  /* ---------------------------------------------------------------- sync */
  async function runSync() {
    if (!CFG || !state.signedIn || state.syncing) return state;
    if (!navigator.onLine) { state.error = 'offline'; emit(); return state; }
    state.syncing = true;
    state.error = null;
    emit();
    try {
      let pushed = 0;
      do { pushed = await push(); } while (pushed >= PUSH_BATCH);
      for (const store of storesForRole()) {
        try { await pullStore(store); } catch (e) {
          state.error = (store + ': ' + (e.message || e));
          pushError(state.error);
        }
      }
      if (state.role === 'warehouse') {
        try { await pullStockView(); } catch (e) { state.error = 'stockview: ' + (e.message || e); pushError(state.error); }
      }
      state.lastSync = new Date().toISOString();
    } catch (err) {
      state.error = err.message || String(err);
      pushError(state.error);
    } finally {
      state.syncing = false;
      try { state.pending = await global.DB.outboxCount(); } catch (e) { /* ignore */ }
      emit();
    }
    return state;
  }

  function syncNow() {
    if (!syncInFlight) {
      syncInFlight = runSync().finally(() => { syncInFlight = null; });
    }
    return syncInFlight;
  }

  function scheduleAfterWrite() {
    if (!CFG || !state.signedIn) return;
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(() => { writeTimer = null; syncNow(); }, WRITE_DEBOUNCE_MS);
  }

  function start() {
    if (!CFG || !state.signedIn || timer) return;
    timer = setInterval(syncNow, POLL_MS);
    global.addEventListener('online', syncNow);
    global.addEventListener('focus', syncNow);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
    global.addEventListener('amirix-db-write', scheduleAfterWrite);
    syncNow();
  }

  /* ----------------------------------------------------------------- gate */
  function needsGate() {
    return !!CFG && !state.signedIn;
  }

  function gate() {
    if (!needsGate()) return Promise.resolve(state.role);
    return new Promise((resolve) => {
      const ar = !global.UI || !global.UI.getLang || global.UI.getLang() === 'ar';
      const cached = (() => { try { return JSON.parse(global.localStorage.getItem(LS_PROFILE) || 'null'); } catch (e) { return null; } })();
      const wrap = document.createElement('div');
      wrap.id = 'cloud-gate';
      wrap.setAttribute('dir', ar ? 'rtl' : 'ltr');
      wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:linear-gradient(160deg,#0b3b39,#087E79);padding:16px';
      wrap.innerHTML =
        '<form id="cg-form" style="width:100%;max-width:380px;background:#fff;border-radius:16px;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.35)">' +
          '<div style="font:700 20px/1.2 Arial,sans-serif;color:#087E79;margin-bottom:4px">AMIRIX</div>' +
          '<div style="font:400 13px/1.5 Arial,sans-serif;color:#555;margin-bottom:18px">' +
            (ar ? 'سجّل الدخول بحسابك للوصول إلى بيانات المصنع المشتركة' : 'Sign in to reach the shared factory data') +
          '</div>' +
          '<label style="display:block;font:600 12px Arial,sans-serif;color:#333;margin-bottom:6px">' + (ar ? 'البريد' : 'Email') + '</label>' +
          '<input id="cg-email" type="email" autocomplete="username" required style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfd8d7;border-radius:8px;margin-bottom:12px" value="' + (cached && cached.email ? String(cached.email).replace(/"/g, '') : '') + '">' +
          '<label style="display:block;font:600 12px Arial,sans-serif;color:#333;margin-bottom:6px">' + (ar ? 'كلمة السر' : 'Password') + '</label>' +
          '<input id="cg-pass" type="password" autocomplete="current-password" required style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfd8d7;border-radius:8px;margin-bottom:14px">' +
          '<div id="cg-err" style="min-height:18px;font:400 12px Arial,sans-serif;color:#b3261e;margin-bottom:8px"></div>' +
          '<button id="cg-go" type="submit" style="width:100%;padding:12px;border:0;border-radius:10px;background:#087E79;color:#fff;font:700 14px Arial,sans-serif">' + (ar ? 'دخول' : 'Sign in') + '</button>' +
          '<div style="font:400 11px/1.5 Arial,sans-serif;color:#777;margin-top:12px">' +
            (ar ? 'لو النت مقطوع، افتح التطبيق بعد أول دخول مرة وهيفضل شغال.' : 'If the internet is down, open the app after one successful sign-in and it keeps working.') +
          '</div>' +
        '</form>';
      document.body.appendChild(wrap);

      const form = wrap.querySelector('#cg-form');
      const errBox = wrap.querySelector('#cg-err');
      const btn = wrap.querySelector('#cg-go');
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const email = wrap.querySelector('#cg-email').value.trim();
        const pass = wrap.querySelector('#cg-pass').value;
        errBox.textContent = '';
        btn.disabled = true;
        btn.textContent = ar ? 'جاري الدخول…' : 'Signing in…';
        try {
          const role = await signIn(email, pass);
          if (role === 'none') throw new Error(ar ? 'الحساب موجود لكنه مش متفعّل. كلّم مدير النظام.' : 'This login exists but is not active yet. Ask the admin.');
          wrap.remove();
          if (global.PERM && global.PERM.setProfile) global.PERM.setProfile({ role: role, email: state.email, fullName: state.fullName, userId: session && session.user_id, active: true });
          start();
          resolve(role);
        } catch (err) {
          errBox.textContent = (err && (err.message || String(err))) || (ar ? 'فشل الدخول' : 'Sign-in failed');
          btn.disabled = false;
          btn.textContent = ar ? 'دخول' : 'Sign in';
        }
      });
    });
  }

  /* ------------------------------------------------- admin tooling (v80) */
  /* مُعرّف مزامنة جديد — نفس صيغة database.js */
  function newSid() {
    try { return crypto.randomUUID(); }
    catch (e) { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  }
  /* بناء صف سحابي من سجل محلي — نفس التحويل الذي تستخدمه المزامنة تمامًا
     (ترجمة العلاقات إلى sid + الأعمدة المطبوعة). يستخدمه معالج الترحيل
     الأولي حتى يكون الرفع مطابقًا تمامًا لما تفعله المزامنة العادية. */
  async function buildCloudRow(store, record, sid, at) {
    const rec = await remapOut(store, record || {});
    return buildRow(store, rec, { sid: sid || (rec && rec.sid) || newSid(), at: at || (rec && rec.updatedAt) || new Date().toISOString() });
  }

  /* --------------------------------------------------------- admin users */
  /* v80: every call goes to the amirix-user-admin Edge Function which verifies
     the caller's admin role server-side. No service key ever reaches the
     browser; the browser can only ask, never execute. */
  async function adminUsers(action, payload) {
    if (!CFG) throw new Error('Cloud is not configured');
    const token = await accessToken();
    const res = await fetch(CFG.url + '/functions/v1/amirix-user-admin', {
      method: 'POST',
      headers: {
        apikey: CFG.key,
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(Object.assign({}, payload || {}, { action }))
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || ('HTTP ' + res.status));
    return data;
  }

  /* --------------------------------------------------------------- public */
  loadStored();
  if (global.DB && global.DB.getSetting) {
    global.DB.getSetting('syncErrorLog', []).then((v) => { if (Array.isArray(v)) errorLog = v; }).catch(() => { /* بداية نظيفة */ });
  }
  global.CLOUD = {
    configured: !!CFG,
    needsGate,
    gate,
    signIn,
    signOut,
    start,
    syncNow,
    status,
    tableFor,
    adminUsers,
    /* v80: أدوات الإدارة والترحيل — إدارة فقط (شاشة المدير) */
    rest,
    buildCloudRow,
    errorLog: () => errorLog.slice(),
    clearErrorLog: () => { errorLog = []; try { global.DB.setSetting('syncErrorLog', []); } catch (e) { /* تجاهل */ } emit(); }
  };

  /* once the shell is ready, keep the queue moving if we already have a session */
  global.addEventListener('load', () => {
    if (!CFG || !state.signedIn) return;
    if (global.PERM && global.PERM.setProfile) global.PERM.setProfile({ role: state.role, email: state.email, fullName: state.fullName, userId: session && session.user_id, active: true });
    start();
  });
})(window);
