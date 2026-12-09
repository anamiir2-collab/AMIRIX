/* =========================================================================
   AMIRIX — إدارة المستخدمين (مدير النظام فقط)
   Uses the server-verified amirix-user-admin Edge Function.
   ========================================================================= */
(function (global) {
  'use strict';
  const App = global.App;
  const UI = global.UI;
  if (!App || !UI) return;

  function esc(v) { return UI.esc(String(v == null ? '' : v)); }
  function toast(msg, type) { if (UI.toast) UI.toast(msg, type || 'ok'); }

  async function renderUserManagement(host) {
    if (!global.PERM || !global.PERM.isAdmin()) {
      host.innerHTML = '<div class="card error-card">هذه الشاشة متاحة لمدير النظام فقط.</div>';
      return;
    }
    if (!global.CLOUD || !global.CLOUD.configured || !global.CLOUD.adminUsers) {
      host.innerHTML = '<div class="card error-card">خدمة إدارة المستخدمين السحابية غير متاحة.</div>';
      return;
    }

    host.innerHTML = `
      <style>
        .uam-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}
        .uam-field{display:flex;flex-direction:column;gap:6px}
        .uam-field label{font-size:12px;color:var(--muted,#64748b);font-weight:700}
        .uam-field input{width:100%;min-height:42px;border:1px solid var(--border,#dbe3e8);border-radius:9px;padding:9px 11px;background:var(--surface,#fff);color:var(--text,#17212b)}
        .uam-hint{font-size:12px;color:var(--muted,#64748b);line-height:1.7}
        .uam-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:14px}
        .uam-status{font-size:12px;font-weight:700}
        .uam-status.on{color:#16845b}.uam-status.off{color:#b45309}
      </style>
      <div class="page-head"><h2>إدارة المستخدمين</h2><div class="head-actions"><button class="btn btn-ghost" id="uam-refresh" type="button">تحديث القائمة</button></div></div>
      <div class="card">
        <h3>إضافة مستخدم جديد</h3>
        <p class="uam-hint">كل حساب جديد يُنشأ تلقائيًا بصلاحية أمين مخزن. لا يوجد تسجيل ذاتي للمستخدمين.</p>
        <form id="uam-form">
          <div class="uam-grid">
            <div class="uam-field"><label for="uam-name">اسم الموظف</label><input id="uam-name" name="full_name" autocomplete="name" required maxlength="100" placeholder="اسم الموظف"></div>
            <div class="uam-field"><label for="uam-email">البريد الإلكتروني</label><input id="uam-email" name="email" type="email" autocomplete="off" required maxlength="254" placeholder="employee@example.com" dir="ltr"></div>
            <div class="uam-field"><label for="uam-password">كلمة المرور الأولية</label><input id="uam-password" name="password" type="password" autocomplete="new-password" minlength="10" required placeholder="10 أحرف على الأقل"></div>
          </div>
          <div class="uam-actions"><button class="btn btn-primary" id="uam-create" type="submit">إضافة المستخدم</button><span class="uam-hint">يُفضّل تسليم كلمة المرور للموظف بطريقة آمنة وطلب تغييرها لاحقًا.</span></div>
        </form>
        <div id="uam-message" class="uam-hint" role="status" aria-live="polite"></div>
      </div>
      <div class="card">
        <div class="page-head"><h3>حسابات النظام</h3><span id="uam-count" class="muted small"></span></div>
        <div id="uam-table" class="table-wrap"><div class="spinner"></div></div>
      </div>`;

    const form = host.querySelector('#uam-form');
    const submit = host.querySelector('#uam-create');
    const message = host.querySelector('#uam-message');
    const table = host.querySelector('#uam-table');
    const count = host.querySelector('#uam-count');

    async function load() {
      table.innerHTML = '<div class="spinner"></div>';
      try {
        const result = await global.CLOUD.adminUsers('list');
        const users = Array.isArray(result.users) ? result.users : [];
        count.textContent = users.length + ' حساب';
        table.innerHTML = `
          <table class="data-table sticky-head">
            <thead><tr><th>الموظف</th><th>البريد الإلكتروني</th><th>الصلاحية</th><th>الحالة</th><th>الإجراء</th></tr></thead>
            <tbody>${users.map(u => `
              <tr>
                <td>${esc(u.full_name || '—')}</td>
                <td dir="ltr">${esc(u.email || '—')}</td>
                <td>${u.role === 'admin' ? 'مدير النظام' : (u.role === 'warehouse' ? 'أمين مخزن' : 'غير مفعّل')}</td>
                <td><span class="uam-status ${u.active ? 'on' : 'off'}">${u.active ? 'نشط' : 'موقوف'}</span></td>
                <td>${u.role === 'admin' ? '<span class="muted small">حساب إداري</span>' : `<button type="button" class="btn btn-sm ${u.active ? 'btn-ghost' : 'btn-primary'}" data-user-id="${esc(u.user_id)}" data-active="${u.active ? 'true' : 'false'}">${u.active ? 'إيقاف' : 'تفعيل'}</button>`}</td>
              </tr>`).join('') || '<tr><td colspan="5" class="empty">لا توجد حسابات</td></tr>'}</tbody>
          </table>`;
      } catch (e) {
        table.innerHTML = '<div class="empty">تعذر تحميل المستخدمين: ' + esc(e.message || e) + '</div>';
      }
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!global.PERM.isAdmin()) return;
      const payload = {
        full_name: host.querySelector('#uam-name').value.trim(),
        email: host.querySelector('#uam-email').value.trim(),
        password: host.querySelector('#uam-password').value
      };
      submit.disabled = true;
      submit.textContent = 'جاري إنشاء الحساب…';
      message.textContent = '';
      try {
        await global.CLOUD.adminUsers('create', payload);
        form.reset();
        message.textContent = 'تم إنشاء الحساب بصلاحية أمين مخزن.';
        toast('تمت إضافة المستخدم', 'ok');
        await load();
      } catch (e) {
        message.textContent = e.message || 'تعذر إنشاء الحساب';
        toast(message.textContent, 'err');
      } finally {
        submit.disabled = false;
        submit.textContent = 'إضافة المستخدم';
      }
    });

    table.addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-user-id]');
      if (!button || !global.PERM.isAdmin()) return;
      const userId = button.dataset.userId;
      const active = button.dataset.active !== 'true';
      if (!confirm(active ? 'هل تريد إعادة تفعيل هذا الحساب؟' : 'هل تريد إيقاف هذا الحساب؟')) return;
      button.disabled = true;
      try {
        await global.CLOUD.adminUsers('set_active', { user_id: userId, active });
        toast(active ? 'تم تفعيل الحساب' : 'تم إيقاف الحساب', 'ok');
        await load();
      } catch (e) {
        toast(e.message || 'تعذر تحديث الحساب', 'err');
        button.disabled = false;
      }
    });

    host.querySelector('#uam-refresh').addEventListener('click', load);
    await load();
  }

  App.registerView('user-management', renderUserManagement);
})(window);
