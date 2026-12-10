/* =========================================================================
   user-management.js — إدارة المستخدمين (مدير النظام فقط) — v80
   -------------------------------------------------------------------------
   كل العمليات تمر عبر Edge Function أمِنة (amirix-user-admin) تتحقق من دور
   المستدعي على الخادم قبل أي تنفيذ: الإنشاء يعطي صلاحية أمين مخزن تلقائيًا،
   ولا يستطيع أمين المخزن فتح هذه الشاشة أصلًا (PERM + RLS).
   الأفعال: list / create / set_active / set_role / reset_password.
   ========================================================================= */
(function (global) {
  'use strict';
  const App = global.App;
  const UI = global.UI;
  if (!App || !UI) return;
  const { esc, toast } = UI;
  const ar = () => UI.getLang() === 'ar';

  const ROLE_LABEL = (role) => role === 'admin'
    ? (ar() ? 'مدير النظام' : 'Admin')
    : role === 'warehouse' ? (ar() ? 'أمين مخزن' : 'Warehouse keeper') : (ar() ? 'غير مفعّل' : 'Disabled');

  /* توليد كلمة مرور أولية آمنة مقترحة للمدير (يستطيع تعديلها قبل الإنشاء) */
  function suggestPassword() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
    try {
      const buf = new Uint32Array(14);
      crypto.getRandomValues(buf);
      return Array.from(buf, (n) => abc[n % abc.length]).join('') + 'A1!';
    } catch (e) {
      return 'Amirix-' + Date.now().toString(36) + 'A1!';
    }
  }

  async function renderUserManagement(host) {
    if (!global.PERM || !global.PERM.isAdmin()) {
      host.innerHTML = '<div class="card error-card">' + (ar() ? 'هذه الشاشة متاحة لمدير النظام فقط.' : 'Admin only.') + '</div>';
      return;
    }
    if (!global.CLOUD || !global.CLOUD.configured || !global.CLOUD.adminUsers) {
      host.innerHTML = '<div class="card error-card">' + (ar() ? 'خدمة إدارة المستخدمين السحابية غير متاحة (تحقق من إعدادات السحابة).' : 'User management service is unavailable.') + '</div>';
      return;
    }

    host.innerHTML = `
      <div class="page-head"><h2>${ar() ? 'إدارة المستخدمين' : 'User management'}</h2>
        <div class="head-actions"><button class="btn btn-ghost" id="uam-refresh" type="button">${ar() ? 'تحديث القائمة' : 'Refresh'}</button></div></div>
      <p class="muted small">${ar() ? 'المدير وحده ينشئ الحسابات. كل حساب جديد يبدأ بصلاحية أمين مخزن، ويمكن رفعه إلى مدير أو إيقافه من هنا. الصلاحيات مطبقة فعليًا في قاعدة البيانات (RLS) لا بالإخفاء فقط.' : 'Only admins create accounts. New accounts start as warehouse keepers; permissions are enforced by database RLS.'}</p>

      <div class="card" id="uam-create-card">
        <h3>${ar() ? 'إضافة مستخدم جديد' : 'Add a new user'}</h3>
        <form id="uam-form" autocomplete="off">
          <div class="uam-grid">
            <label class="field"><span>${ar() ? 'اسم الموظف' : 'Full name'}</span>
              <input id="uam-name" maxlength="100" required placeholder="${ar() ? 'الاسم الكامل' : 'Full name'}"></label>
            <label class="field"><span>${ar() ? 'البريد الإلكتروني' : 'Email'}</span>
              <input id="uam-email" type="email" required maxlength="254" dir="ltr" placeholder="employee@example.com"></label>
            <label class="field"><span>${ar() ? 'كلمة المرور الأولية' : 'Initial password'}</span>
              <div class="uam-pass-row">
                <input id="uam-password" type="text" required minlength="10" dir="ltr" title="${ar() ? '10 أحرف على الأقل' : 'at least 10 characters'}">
                <button type="button" class="btn btn-ghost btn-sm" id="uam-gen">${ar() ? 'توليد' : 'Generate'}</button>
              </div></label>
            <label class="field"><span>${ar() ? 'الصلاحية' : 'Role'}</span>
              <select id="uam-role">
                <option value="warehouse" selected>${ar() ? 'أمين مخزن (افتراضي)' : 'Warehouse keeper (default)'}</option>
                <option value="admin">${ar() ? 'مدير النظام' : 'Admin'}</option>
              </select></label>
          </div>
          <div class="uam-actions">
            <button class="btn btn-primary" id="uam-create" type="submit">${ar() ? 'إضافة المستخدم' : 'Create user'}</button>
            <span class="muted small">${ar() ? 'سلّم كلمة المرور للموظف بطريقة آمنة واطلب تغييرها.' : 'Hand the password to the employee securely.'}</span>
          </div>
        </form>
        <div id="uam-message" class="uam-hint" role="status" aria-live="polite"></div>
      </div>

      <div class="card">
        <div class="card-head-row"><h3>${ar() ? 'حسابات النظام' : 'System accounts'}</h3><span id="uam-count" class="muted small"></span></div>
        <div class="card filters" id="uam-filters">
          <input type="text" id="uam-q" placeholder="${ar() ? 'بحث بالاسم أو البريد…' : 'Search name or email…'}">
          <select id="uam-frole">
            <option value="">${ar() ? 'الصلاحية: الكل' : 'Role: all'}</option>
            <option value="admin">${ar() ? 'مدير النظام' : 'Admin'}</option>
            <option value="warehouse">${ar() ? 'أمين مخزن' : 'Warehouse keeper'}</option>
          </select>
        </div>
        <div id="uam-table" class="table-wrap"><div class="spinner"></div></div>
      </div>`;

    const form = host.querySelector('#uam-form');
    const submit = host.querySelector('#uam-create');
    const message = host.querySelector('#uam-message');
    const table = host.querySelector('#uam-table');
    const countEl = host.querySelector('#uam-count');
    const qInput = host.querySelector('#uam-q');
    const roleSel = host.querySelector('#uam-frole');
    host.querySelector('#uam-password').value = suggestPassword();

    host.querySelector('#uam-gen').addEventListener('click', () => {
      host.querySelector('#uam-password').value = suggestPassword();
    });

    let users = [];

    async function load() {
      table.innerHTML = '<div class="spinner"></div>';
      try {
        const result = await global.CLOUD.adminUsers('list');
        users = Array.isArray(result.users) ? result.users : [];
        draw();
      } catch (e) {
        table.innerHTML = '<div class="empty">' + esc(e.message || 'load failed') + '</div>';
      }
    }

    function draw() {
      const q = qInput.value.trim().toLowerCase();
      const fr = roleSel.value;
      const rows = users.filter((u) =>
        (!fr || u.role === fr) &&
        (!q || String(u.full_name || '').toLowerCase().includes(q) || String(u.email || '').toLowerCase().includes(q)));
      countEl.textContent = users.length + ' ' + (ar() ? 'حساب' : 'accounts');
      table.innerHTML = `
        <table class="data-table sticky-head">
          <thead><tr>
            <th>${ar() ? 'الموظف' : 'Name'}</th><th>${ar() ? 'البريد الإلكتروني' : 'Email'}</th>
            <th>${ar() ? 'الصلاحية' : 'Role'}</th><th>${ar() ? 'الحالة' : 'Status'}</th>
            <th>${ar() ? 'آخر نشاط' : 'Last activity'}</th><th class="actions-cell">${ar() ? 'إجراءات' : 'Actions'}</th>
          </tr></thead>
          <tbody>${rows.length ? rows.map((u) => {
            const me = global.PERM.state.email && String(u.email || '').toLowerCase() === String(global.PERM.state.email).toLowerCase();
            const isAdminRow = u.role === 'admin';
            const lastAt = u.last_sign_in_at || u.created_at;
            return `<tr>
              <td>${esc(u.full_name || '—')}${me ? ' <span class="brand-badge">أنت</span>' : ''}</td>
              <td dir="ltr">${esc(u.email || '—')}</td>
              <td>${esc(ROLE_LABEL(u.role))}</td>
              <td><span class="uam-status ${u.active !== false ? 'on' : 'off'}">${u.active !== false ? (ar() ? 'نشط' : 'Active') : (ar() ? 'موقوف' : 'Suspended')}</span></td>
              <td class="small" dir="ltr">${esc(lastAt ? new Date(lastAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—')}</td>
              <td class="actions-cell">
                ${me ? '<span class="muted small">' + (ar() ? 'حسابك الحالي' : 'Your account') + '</span>'
                  : isAdminRow
                    ? '<span class="muted small">' + (ar() ? 'حساب إداري' : 'Admin account') + '</span>'
                    : `<button type="button" class="btn btn-sm ${u.active !== false ? 'btn-ghost' : 'btn-primary'}" data-act="active" data-user="${esc(u.user_id)}" data-next="${u.active !== false ? 'false' : 'true'}">${u.active !== false ? (ar() ? 'إيقاف' : 'Suspend') : (ar() ? 'تفعيل' : 'Activate')}</button>
                       <button type="button" class="btn btn-sm btn-ghost" data-act="role" data-user="${esc(u.user_id)}" data-email="${esc(u.email)}">${ar() ? 'ترقية لمدير' : 'Promote'}</button>
                       <button type="button" class="btn btn-sm btn-ghost" data-act="reset" data-email="${esc(u.email)}">${ar() ? 'كلمة مرور' : 'Password'}</button>`}
              </td>
            </tr>`;
          }).join('') : `<tr><td colspan="6" class="empty">${ar() ? 'لا توجد حسابات مطابقة' : 'No matching accounts'}</td></tr>`}</tbody>
        </table>`;
    }

    qInput.addEventListener('input', draw);
    roleSel.addEventListener('change', draw);
    host.querySelector('#uam-refresh').addEventListener('click', () => { load(); toast(ar() ? 'تم التحديث' : 'Refreshed', 'ok'); });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!global.PERM.isAdmin()) return;
      const name = host.querySelector('#uam-name').value.trim();
      const email = host.querySelector('#uam-email').value.trim();
      const password = host.querySelector('#uam-password').value;
      const role = host.querySelector('#uam-role').value || 'warehouse';
      if (password.length < 10) {
        message.textContent = ar() ? 'كلمة المرور يجب أن تكون 10 أحرف على الأقل.' : 'Password must be at least 10 characters.';
        return;
      }
      if (!confirmDialogCreate(name, email, role)) return;
      submit.disabled = true;
      submit.textContent = ar() ? 'جاري إنشاء الحساب…' : 'Creating…';
      message.textContent = '';
      try {
        await global.CLOUD.adminUsers('create', { full_name: name, email: email, password: password, role: role });
        form.reset();
        host.querySelector('#uam-password').value = suggestPassword();
        message.textContent = ar() ? 'تم إنشاء الحساب بنجاح.' : 'Account created.';
        toast(ar() ? 'تمت إضافة المستخدم' : 'User created', 'ok');
        await load();
      } catch (e) {
        message.textContent = e.message || (ar() ? 'تعذر إنشاء الحساب' : 'Create failed');
        toast(message.textContent, 'err');
      } finally {
        submit.disabled = false;
        submit.textContent = ar() ? 'إضافة المستخدم' : 'Create user';
      }
    });

    function confirmDialogCreate(name, email, role) {
      return global.confirm(ar()
        ? 'إنشاء حساب جديد؟\nالاسم: ' + name + '\nالبريد: ' + email + '\nالصلاحية: ' + ROLE_LABEL(role)
        : 'Create account?\nName: ' + name + '\nEmail: ' + email + '\nRole: ' + ROLE_LABEL(role));
    }

    table.addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-act]');
      if (!button || !global.PERM.isAdmin()) return;
      const act = button.dataset.act;
      try {
        if (act === 'active') {
          const next = button.dataset.next === 'true';
          if (!global.confirm(next ? (ar() ? 'إعادة تفعيل هذا الحساب؟' : 'Re-activate this account?') : (ar() ? 'إيقاف هذا الحساب ومنع دخوله فورًا؟' : 'Suspend this account?'))) return;
          button.disabled = true;
          await global.CLOUD.adminUsers('set_active', { user_id: button.dataset.user, active: next });
          toast(next ? (ar() ? 'تم تفعيل الحساب' : 'Activated') : (ar() ? 'تم إيقاف الحساب' : 'Suspended'), 'ok');
          await load();
        } else if (act === 'role') {
          if (!global.confirm(ar() ? 'ترقية هذا الحساب إلى مدير النظام؟ سيمتلك كل الصلاحيات.' : 'Promote to admin? Full permissions.')) return;
          button.disabled = true;
          await global.CLOUD.adminUsers('set_role', { user_id: button.dataset.user, role: 'admin' });
          toast(ar() ? 'تم ترقية الحساب' : 'Promoted', 'ok');
          await load();
        } else if (act === 'reset') {
          const newPass = suggestPassword();
          const typed = global.prompt(ar() ? 'كلمة المرور الجديدة للحساب ' + button.dataset.email + ' (اتركها كما اقترحنا أو عدّلها):' : 'New password for ' + button.dataset.email + ':', newPass);
          if (typed == null) return;
          if (typed.length < 10) { toast(ar() ? 'كلمة المرور قصيرة (10 أحرف على الأقل)' : 'Password too short', 'err'); return; }
          button.disabled = true;
          await global.CLOUD.adminUsers('reset_password', { email: button.dataset.email, password: typed });
          toast(ar() ? 'تم تعيين كلمة المرور الجديدة' : 'Password updated', 'ok');
          button.disabled = false;
        }
      } catch (e) {
        toast(e.message || 'failed', 'err');
        button.disabled = false;
      }
    });

    await load();
  }

  App.registerView('user-management', renderUserManagement);
})(window);
