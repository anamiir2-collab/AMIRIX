/* =========================================================================
   datamigration.js — معالج الترحيل الأولي للبيانات المحلية إلى السحابة — v80
   -------------------------------------------------------------------------
   شاشة مدير النظام فقط (الإدارة → ترحيل البيانات الأولية). الهدف: نقل قاعدة
   البيانات المحلية القائمة (قبل تفعيل المزامنة الجماعية) إلى Supabase بأمان
   كامل وبدون أي فقد أو تكرار:

   1) فحص البيانات المحلية وحساب عدد السجلات لكل مخزن.
   2) مقارنة المحلي بالسحابي بالمعرّف المستقر (sid) وتاريخ آخر تحديث.
   3) كشف المكرر والمتعارض (نفس sid بقيمتين — الأحدث يفوز والمختلف يُوثَّق).
   4) عرض تقرير كامل قبل الرفع.
   5) تأكيد صريح من المدير (خانة اختيار + زر منفصل).
   6) رفع مجمّع Idempotent (upsert merge-duplicates على sid/key) مع نقطة
      استئناف محفوظة — أي انقطاع لا يعيد رفع ما تم بنجاح ولا يكرر سجلات.
   7) تحقق بعد الرفع: عدد صفوف السحابة لكل جدول >= ما أُرسل منه.
   8) لا يُحذف أو يُستبدل أي سجل سحابي ببيانات محلية أقدم أبدًا.

   يعتمد على CLOUD.rest / CLOUD.buildCloudRow (نفس مسار المزامنة العادية)
   وDB.getAll / DB.bulkPut — لا منطق حسابات مخزون هنا إطلاقًا.
   ========================================================================= */
(function (global) {
  'use strict';
  const App = global.App;
  const UI = global.UI;
  if (!App || !UI) return;
  const { esc, fmtNum, toast } = UI;
  const ar = () => UI.getLang() === 'ar';

  /* المخازن القابلة للترحيل — بنفس ترتيب وحدود cloud.js STORES.
     settings تُرحَّل بمفاتيحها المستقرة باستثناء مفاتيح الجهاز المحلي. */
  const STORES = [
    'products', 'transactions', 'rolls', 'reels', 'permits', 'customers',
    'suppliers', 'purchases', 'receives', 'supreturns', 'qualityissues',
    'audit', 'settings'
  ];
  const LOCAL_SETTING_KEYS = new Set(['session', 'cloudConfig', 'lastImport',
    'syncCursor:products', 'syncCursor:transactions', 'syncCursor:rolls', 'syncCursor:reels',
    'syncCursor:permits', 'syncCursor:customers', 'syncCursor:suppliers', 'syncCursor:purchases',
    'syncCursor:receives', 'syncCursor:supreturns', 'syncCursor:qualityissues', 'syncCursor:audit',
    'syncCursor:settings', 'syncErrorLog']);
  const isLocalSetting = (key) => LOCAL_SETTING_KEYS.has(String(key)) || String(key).indexOf('syncCursor:') === 0;
  const CHUNK = 25;
  const CKPT_KEY = 'migrationCheckpoint';
  /* حارس حياة الشاشة: الاستدعاءات غير المتزامنة (فحص/مزامنة/رسم) قد تستمر
     بعد مغادرة الشاشة — أي كتابة DOM بعدها تُلغى بدل أن تكسر الشاشة الجديدة */
  const alive = (host) => !!host && host.isConnected && !!host.querySelector('#dm-sync-body');

  const T = () => global.CLOUD.tableFor;

  function fmtDT(iso) {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return String(iso); }
  }

  async function renderDataMigration(host) {
    if (!global.PERM || !global.PERM.isAdmin()) {
      host.innerHTML = '<div class="card error-card">' + (ar() ? 'هذه الشاشة متاحة لمدير النظام فقط.' : 'Admin only.') + '</div>';
      return;
    }
    const cloud = global.CLOUD;
    if (!cloud || !cloud.configured) {
      host.innerHTML = '<div class="card error-card">' + (ar() ? 'السحابة غير مهيأة — لا يمكن الترحيل.' : 'Cloud not configured.') + '</div>';
      return;
    }

    host.innerHTML = `
      <div class="page-head"><h2>${ar() ? 'ترحيل البيانات الأولية' : 'Initial data migration'}</h2>
        <div class="head-actions"><button class="btn btn-ghost" id="dm-rescan" type="button">${ar() ? 'إعادة الفحص' : 'Re-scan'}</button></div></div>
      <p class="muted small">${ar() ? 'نقل آمن لبيانات هذا الجهاز إلى السحابة قبل تفعيل المزامنة على بقية الأجهزة. لا يُحذف أي سجل سحابي، ولا يُرفع إلا الأحدث، وكل عملية قابلة لإعادة التشغيل دون تكرار.' : 'Safe one-time upload of this device data. Idempotent, resumable, never replaces newer cloud rows.'}</p>

      <div class="card" id="dm-sync-card">
        <h3>${ar() ? 'حالة المزامنة السحابية' : 'Cloud sync status'}</h3>
        <div id="dm-sync-body" class="dm-sync-body"><div class="spinner"></div></div>
      </div>

      <div class="card">
        <div class="card-head-row"><h3>1–3) ${ar() ? 'الفحص والمقارنة' : 'Scan & compare'}</h3>
          <span id="dm-summary" class="muted small"></span></div>
        <div id="dm-scan" class="table-wrap"><div class="spinner"></div></div>
        <p class="muted small" id="dm-scan-note"></p>
      </div>

      <div class="card" id="dm-confirm-card" hidden>
        <h3>4–5) ${ar() ? 'التقرير والتأكيد' : 'Report & confirmation'}</h3>
        <div id="dm-report" class="dm-report"></div>
        <label class="field dm-confirm-row">
          <input type="checkbox" id="dm-ack">
          <span>${ar() ? 'أفهم أن الرفع سيضيف/يحدّث السجلات أعلاه في السحابة فقط (upsert)، ولن يحذف أو يستبدل أي سجل سحابي أحدث.' : 'I understand the upload only upserts the rows above and never deletes or overwrites newer cloud rows.'}</span>
        </label>
        <div class="uam-actions">
          <button class="btn btn-primary" id="dm-start" type="button" disabled>${ar() ? 'بدء الرفع الآمن' : 'Start safe upload'}</button>
          <span class="muted small" id="dm-progress"></span>
        </div>
      </div>

      <div class="card" id="dm-verify-card" hidden>
        <h3>6–8) ${ar() ? 'التنفيذ والتحقق' : 'Upload & verify'}</h3>
        <div id="dm-verify" class="dm-report"></div>
      </div>`;

    const scanBox = host.querySelector('#dm-scan');
    const reportBox = host.querySelector('#dm-report');
    const verifyBox = host.querySelector('#dm-verify');
    const confirmCard = host.querySelector('#dm-confirm-card');
    const verifyCard = host.querySelector('#dm-verify-card');
    const ack = host.querySelector('#dm-ack');
    const startBtn = host.querySelector('#dm-start');
    const progressEl = host.querySelector('#dm-progress');
    const summaryEl = host.querySelector('#dm-summary');

    /* ------------------------------------------------ حالة المزامنة */
    function paintSync() {
      if (!alive(host)) return;
      const body = host.querySelector('#dm-sync-body');
      const s = cloud.status();
      const errs = (cloud.errorLog && cloud.errorLog()) || [];
      const pending = Number(s.pending) || 0;
      body.innerHTML = `
        <table class="data-table dm-mini">
          <tbody>
            <tr><td>${ar() ? 'الحساب' : 'Account'}</td><td dir="ltr">${s.signedIn ? esc(s.email || '—') : '<strong>' + (ar() ? 'غير مسجّل — سجّل الدخول أولًا' : 'Not signed in') + '</strong>'}</td></tr>
            <tr><td>${ar() ? 'الصلاحية' : 'Role'}</td><td>${esc(s.role || '—')}</td></tr>
            <tr><td>${ar() ? 'عمليات معلقة (طابور الصادر)' : 'Pending outbox'}</td><td><strong>${fmtNum(pending)}</strong></td></tr>
            <tr><td>${ar() ? 'آخر مزامنة' : 'Last sync'}</td><td>${esc(fmtDT(s.lastSync))}</td></tr>
            <tr><td>${ar() ? 'أخطاء المزامنة الأخيرة' : 'Recent sync errors'}</td><td>${errs.length ? esc(errs[0].message) + (errs.length > 1 ? ' <span class="muted small">(+' + (errs.length - 1) + ')</span>' : '') : '<span class="uam-status on">' + (ar() ? 'لا أخطاء' : 'none') + '</span>'}</td></tr>
          </tbody>
        </table>
        <div class="uam-actions">
          <button class="btn btn-ghost btn-sm" id="dm-syncnow" type="button">${ar() ? 'مزامنة الآن' : 'Sync now'}</button>
          <button class="btn btn-ghost btn-sm" id="dm-errclear" type="button">${ar() ? 'مسح سجل الأخطاء' : 'Clear error log'}</button>
        </div>`;
      body.querySelector('#dm-syncnow').addEventListener('click', () => { cloud.syncNow(); toast(ar() ? 'تم طلب مزامنة' : 'Sync requested', 'info'); setTimeout(paintSync, 1500); });
      body.querySelector('#dm-errclear').addEventListener('click', () => { cloud.clearErrorLog(); paintSync(); });
    }

    /* ------------------------------------------- الفحص والمقارنة */
    let plan = null;   /* [{store, local, cloud, uploadKeys, ...}] */
    let pendingOutbox = 0;

    async function fetchCloudRows(store) {
      const table = T()(store);
      if (store === 'settings') {
        return (await cloud.rest(table + '?select=key,updated_at&order=updated_at.asc&limit=5000')) || [];
      }
      if (store === 'audit') {
        return (await cloud.rest(table + '?select=sid,payload,at&order=at.asc&limit=5000')) || [];
      }
      return (await cloud.rest(table + '?select=sid,updated_at,deleted&order=updated_at.asc&limit=5000')) || [];
    }

    async function scan() {
      if (!alive(host)) return;
      scanBox.innerHTML = '<div class="spinner"></div>';
      plan = [];
      const outboxPending = await global.DB.outboxCount().catch(() => 0);
      pendingOutbox = Number(outboxPending) || 0;
      for (const store of STORES) {
        const localRows = await global.DB.getAll(store);
        let local = [];
        if (store === 'settings') {
          local = localRows.filter((r) => !isLocalSetting(r.key));
        } else {
          local = localRows;
        }
        let cloudRows = [];
        let cloudErr = null;
        try { cloudRows = await fetchCloudRows(store); }
        catch (e) { cloudErr = e.message || String(e); }

        const localBySid = new Map();
        for (const r of local) {
          const sid = store === 'settings' ? String(r.key) : (r.sid || null);
          if (sid != null) localBySid.set(String(sid), r);
        }
        const cloudBySid = new Map();
        for (const r of cloudRows) {
          const sid = store === 'settings' ? String(r.key) : String(r.sid);
          cloudBySid.set(sid, r);
        }
        let missingCloud = 0, newerLocal = 0, newerCloud = 0, same = 0, conflicts = 0;
        const uploadKeys = [];
        for (const lr of local) {
          const sid = store === 'settings' ? String(lr.key) : (lr.sid ? String(lr.sid) : null);
          const localKey = sid || ('local:' + String(lr.id));
          if (!sid) {
            /* سجل محلي بلا sid لا يمكن أن يطابق سجلًا سحابيًا؛ سيُنشأ له sid ثابت قبل الرفع. */
            missingCloud++;
            uploadKeys.push(localKey);
            continue;
          }
          const cr = cloudBySid.get(sid);
          if (!cr) { missingCloud++; uploadKeys.push(localKey); continue; }
          const lAt = store === 'audit' ? (lr.at || '') : (lr.updatedAt || lr.updated_at || lr.createdAt || lr.at || '');
          const cAt = store === 'settings' ? (cr.updated_at || '') : (store === 'audit' ? (cr.at || '') : (cr.updated_at || ''));
          /* عند غياب توقيت محلي لا نسمح له بالكتابة فوق سجل سحابي موجود. */
          if (!lAt) { same++; continue; }
          if (!cAt || lAt > cAt) {
            newerLocal++;
            uploadKeys.push(localKey);
            conflicts++;
          } else if (lAt < cAt) {
            newerCloud++;
            conflicts++;
          } else {
            same++;
          }
        }
        let missingLocal = 0;
        for (const sid of cloudBySid.keys()) if (!localBySid.has(sid)) missingLocal++;
        plan.push({ store, local: local.length, cloud: cloudRows.length, uploadKeys, missingCloud, missingLocal, newerLocal, newerCloud, same, conflicts, cloudErr });
      }
      if (!alive(host)) return;
      drawScan(outboxPending);
      drawReport();
      summaryEl.textContent = ar()
        ? plan.reduce((s, p) => s + p.local, 0) + ' سجلًا محليًا — ' + plan.reduce((s, p) => s + p.missingCloud + p.newerLocal, 0) + ' مطلوب رفعها'
        : plan.reduce((s, p) => s + p.local, 0) + ' local rows — ' + plan.reduce((s, p) => s + p.missingCloud + p.newerLocal, 0) + ' to upload';
    }

    function drawScan(outboxPending) {
      scanBox.innerHTML = `
        <table class="data-table sticky-head">
          <thead><tr>
            <th>${ar() ? 'المخزن' : 'Store'}</th><th class="num">${ar() ? 'محلي' : 'Local'}</th>
            <th class="num">${ar() ? 'سحابي' : 'Cloud'}</th><th class="num">${ar() ? 'سيرفع (جديد/أحدث)' : 'To upload'}</th>
            <th class="num">${ar() ? 'أحدث في السحابة (سيُسحب)' : 'Cloud newer (pull)'}</th>
            <th class="num">${ar() ? 'فقط في السحابة' : 'Cloud only'}</th>
            <th>${ar() ? 'ملاحظة' : 'Note'}</th>
          </tr></thead>
          <tbody>${plan.map((p) => `<tr${p.cloudErr ? ' class="dm-warn-row"' : ''}>
            <td>${esc(p.store)}</td>
            <td class="num">${fmtNum(p.local)}</td>
            <td class="num">${p.cloudErr ? '⚠' : fmtNum(p.cloud)}</td>
            <td class="num"><strong>${fmtNum(p.missingCloud + p.newerLocal)}</strong></td>
            <td class="num">${fmtNum(p.newerCloud)}</td>
            <td class="num">${fmtNum(p.missingLocal)}</td>
            <td class="small muted">${p.cloudErr ? esc(p.cloudErr) : (p.store === 'settings' ? (ar() ? 'مفاتيح مستقرة — تُستبعد مفاتيح الجهاز' : 'stable keys') : '')}</td>
          </tr>`).join('')}</tbody>
        </table>`;
      const noteEl = host.querySelector('#dm-scan-note');
      if (!noteEl) return;
      noteEl.textContent = ar()
        ? ('الطابور المحلي الحالي يحتوي ' + fmtNum(outboxPending) + ' عملية معلقة ستُرفع أيضًا آليًا بالمزامنة العادية. الترحيل يغطي السجلات نفسها بطريقة Idempotent.')
        : ('Current outbox has ' + fmtNum(outboxPending) + ' pending ops handled by regular sync too.');
    }

    function drawReport() {
      const totalUpload = plan.reduce((s, p) => s + p.missingCloud + p.newerLocal, 0);
      const scanBlocked = plan.some((p) => p.cloudErr);
      confirmCard.hidden = totalUpload === 0 && !scanBlocked;
      startBtn.disabled = scanBlocked || !ack.checked;
      reportBox.innerHTML = `
        <ul class="dm-list">
          <li>${ar() ? 'سيرفع' : 'Will upload'}: <strong>${fmtNum(totalUpload)}</strong> ${ar() ? 'سجلًا عبر' : 'rows in'} ${plan.filter((p) => p.missingCloud + p.newerLocal > 0).length} ${ar() ? 'جداول' : 'tables'}</li>
          <li>${ar() ? 'سيتجاهل' : 'Skipped (cloud newer or equal)'}: <strong>${fmtNum(plan.reduce((s, p) => s + p.newerCloud + p.same, 0))}</strong></li>
          <li>${ar() ? 'تعارضات موثقة (الأحدث يفوز)' : 'Documented conflicts (latest wins)'}: <strong>${fmtNum(plan.reduce((s, p) => s + p.conflicts, 0))}</strong></li>
          <li>${ar() ? 'لن يُحذف أي سجل سحابي، ولمفاتيح الإعدادات المحلية (الجلسة/الكاش) لا ترحيل' : 'No cloud row is deleted; device-local settings are excluded'}</li>
          ${scanBlocked ? '<li class="dm-warn-row">' + (ar() ? 'تعذر فحص جدول واحد أو أكثر؛ أعد الفحص قبل السماح بالرفع.' : 'One or more cloud scans failed; re-scan before uploading.') + '</li>' : ''}
        </ul>`;
    }

    ack.addEventListener('change', () => { startBtn.disabled = !ack.checked; });

    /* ------------------------------------------------- الرفع والتحقق */
    function saveCheckpoint(v) {
      return global.DB.setSetting(CKPT_KEY, v);
    }
    async function loadCheckpoint() {
      return global.DB.getSetting(CKPT_KEY, null);
    }

    async function uploadStore(p, onProgress) {
      const localRows = await global.DB.getAll(p.store);
      const uploadKeys = new Set((p.uploadKeys || []).map(String));
      let rows = (p.store === 'settings' ? localRows.filter((r) => !isLocalSetting(r.key)) : localRows).filter((r) => {
        const key = p.store === 'settings' ? String(r.key) : (r.sid ? String(r.sid) : ('local:' + String(r.id)));
        return uploadKeys.has(key);
      });
      /* ترتيب ثابت لضمان قابلية الاستئناف حتى لو تغيّرت قائمة السجلات بعد إعادة الفحص. */
      rows.sort((a, b) => String((a.id != null ? a.id : a.key)) < String((b.id != null ? b.id : b.key)) ? -1 : 1);
      const ckpt = (await loadCheckpoint()) || {};
      const doneMap = ckpt[p.store] && typeof ckpt[p.store] === 'object' && !Array.isArray(ckpt[p.store]) ? ckpt[p.store] : {};
      const rowKey = (r) => p.store === 'settings' ? String(r.key) : (r.sid ? String(r.sid) : ('local:' + String(r.id)));
      const revision = (r) => String(r.updatedAt || r.updated_at || r.createdAt || r.at || JSON.stringify(r));
      rows = rows.filter((r) => doneMap[rowKey(r)] !== revision(r));
      let pushed = 0;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const chunkRows = [];
        const completed = [];
        for (const r of chunk) {
          const sid = p.store === 'settings' ? String(r.key) : (r.sid || null);
          const at = p.store === 'audit' ? (r.at || new Date().toISOString()) : (r.updatedAt || r.updated_at || r.createdAt || r.at || new Date().toISOString());
          const row = await global.CLOUD.buildCloudRow(p.store, r, sid, at);
          chunkRows.push(row);
          completed.push({ key: rowKey(r), revision: revision(r) });
          /* سجلات بلا sid: ثبت المعرّف محليًا عبر bulkPut دون تغيير updatedAt. */
          if (p.store !== 'settings' && !r.sid && row.sid) {
            const stamped = Object.assign({}, r, { sid: row.sid, syncedAt: new Date().toISOString() });
            await global.DB.bulkPut(p.store, [stamped]);
          }
        }
        const conflict = p.store === 'settings' ? 'key' : 'sid';
        await global.CLOUD.rest(T()(p.store) + '?on_conflict=' + conflict, {
          method: 'POST',
          body: chunkRows,
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }
        });
        pushed += chunkRows.length;
        for (const item of completed) doneMap[item.key] = item.revision;
        await saveCheckpoint(Object.assign({}, ckpt, { [p.store]: doneMap }));
        onProgress(p.store, Math.min(i + CHUNK, rows.length), rows.length);
      }
      return pushed;
    }

    async function verifyStore(p) {
      try {
        const rows = await fetchCloudRows(p.store);
        const expectedMin = Math.max(Number(p.local) || 0, Number(p.cloud) || 0);
        return { store: p.store, cloud: rows.length, expectedMin, ok: rows.length >= expectedMin };
      } catch (e) {
        return { store: p.store, cloud: null, expectedMin: p.missingCloud, ok: false, err: e.message || String(e) };
      }
    }

    startBtn.addEventListener('click', async () => {
      if (!global.PERM.isAdmin()) return;
      if (plan && plan.some((p) => p.cloudErr)) { toast(ar() ? 'أعد الفحص أولًا؛ لا يمكن الرفع مع وجود خطأ في قراءة السحابة.' : 'Re-scan first; cloud read errors block migration.', 'err'); return; }
      if (pendingOutbox > 0) { toast(ar() ? 'نفّذ المزامنة العادية حتى يصبح طابور العمليات المعلقة صفرًا، ثم أعد الفحص.' : 'Sync pending changes until the outbox is empty, then re-scan.', 'err'); return; }
      if (!global.confirm(ar() ? 'بدء الرفع الآمن الآن؟ العملية قابلة للاستئناف عند الانقطاع.' : 'Start the safe upload? It is resumable.')) return;
      startBtn.disabled = true;
      verifyCard.hidden = false;
      try {
        let uploadFailed = false;
        for (const p of plan) {
          const toUpload = p.uploadKeys ? p.uploadKeys.length : (p.missingCloud + p.newerLocal);
          if (!toUpload) continue;
          progressEl.textContent = (ar() ? 'جارٍ الرفع: ' : 'Uploading: ') + p.store + ' …';
          try {
            const n = await uploadStore(p, (store, done, total) => {
              progressEl.textContent = (ar() ? 'جارٍ الرفع: ' : 'Uploading: ') + store + ' ' + fmtNum(done) + '/' + fmtNum(total);
            });
            p.uploaded = n;
          } catch (e) {
            p.uploadError = e.message || String(e);
            uploadFailed = true;
            toast((ar() ? 'توقف الرفع عند ' : 'Upload stopped at ') + p.store + ': ' + p.uploadError, 'err');
            break; /* تبقى نقطة الحفظ كما هي ليستأنف منها لاحقًا */
          }
        }
        progressEl.textContent = ar() ? 'جارٍ التحقق من النتائج…' : 'Verifying…';
        const results = [];
        for (const p of plan) results.push(await verifyStore(p));
        verifyBox.innerHTML = `
          <table class="data-table">
            <thead><tr><th>${ar() ? 'الجدول' : 'Table'}</th><th class="num">${ar() ? 'أُرسل' : 'Sent'}</th>
              <th class="num">${ar() ? 'صفوف السحابة بعد الرفع' : 'Cloud rows after'}</th><th>${ar() ? 'الحالة' : 'Status'}</th></tr></thead>
          <tbody>${results.map((r) => `<tr>
            <td>${esc(r.store)}</td><td class="num">${fmtNum((plan.find((x) => x.store === r.store) || {}).uploaded || 0)}</td>
            <td class="num">${r.cloud == null ? '⚠' : fmtNum(r.cloud)}</td>
            <td>${r.ok ? '<span class="uam-status on">' + (ar() ? 'سليم ✓' : 'verified ✓') + '</span>' : '<span class="uam-status off">' + esc(r.err || (ar() ? 'يحتاج مراجعة' : 'needs review')) + '</span>'}</td>
          </tr>`).join('')}</tbody></table>`;
        const failedStores = results.filter((r) => !r.ok).map((r) => r.store);
        if (uploadFailed || failedStores.length) {
          const checkpoint = (await loadCheckpoint()) || {};
          /* إذا فشل التحقق بعد اكتمال الإرسال، أعد رفع هذا المخزن من البداية؛ upsert آمن. */
          for (const store of failedStores) checkpoint[store] = {};
          await saveCheckpoint(checkpoint);
          progressEl.textContent = ar()
            ? 'لم يكتمل الترحيل. نقطة الاستئناف محفوظة؛ راجع الأخطاء ثم أعد المحاولة.'
            : 'Migration is incomplete. The resume checkpoint was kept; review errors and retry.';
          toast(ar() ? 'الترحيل لم يكتمل — لم تُمسح نقطة الاستئناف' : 'Migration incomplete — checkpoint preserved', 'err');
          return;
        }
        await saveCheckpoint(null);
        progressEl.textContent = ar() ? 'اكتمل. يمكنك تشغيل مزامنة الآن لسحب أي سجلات سحابية أحدث.' : 'Done. Run "Sync now" to pull any newer cloud rows.';
        toast(ar() ? 'انتهى الترحيل والتحقق' : 'Migration & verification finished', 'ok');
        /* أحداث التدقيق: عملية إدارية حساسة موثقة محليًا */
        global.DB.logAudit({ entity: 'database', action: 'edit', entityId: 'migration', details: ar() ? 'ترحيل أولي إلى السحابة — تم التحقق' : 'Initial cloud migration verified' }).catch(() => {});
      } finally {
        startBtn.disabled = false;
        ack.checked = false;
      }
    });

    host.querySelector('#dm-rescan').addEventListener('click', () => { scan(); toast(ar() ? 'أعيد الفحص' : 'Re-scanned', 'ok'); });

    /* استئناف تلقائي: إن وُجدت نقطة حفظ سابقة اعرضها وأعد تفعيل الزر */
    loadCheckpoint().then((ck) => {
      if (ck && Object.keys(ck).length) {
        const pendingStores = Object.keys(ck).filter((k) => ck[k] > 0);
        if (pendingStores.length) {
          reportBox.insertAdjacentHTML('beforeend', `<p class="dm-resume">${ar() ? '⚠ توجد نقطة استئناف محفوظة للجداول: ' : '⚠ Saved checkpoint for: '}${esc(pendingStores.join(', '))}${ar() ? ' — عند بدء الرفع سيكمل من حيث توقف.' : ' — upload will resume from there.'}</p>`);
        }
      }
    });

    paintSync();
    global.addEventListener('amirix-cloud-status', paintSync);
    await scan();
  }

  App.registerView('data-migration', renderDataMigration);
})(window);
