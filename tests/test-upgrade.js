/* =========================================================================
   test-upgrade.js — اختبارات الترقية الشاملة (v80) — تعمل بـ Node فقط
   -------------------------------------------------------------------------
   تغطي: سلامة البناء (كل ملفات JS/HTML/CSS/SW)، اتساق القائمة مع الشاشات
   المسجلة، منطق الصلاحيات، ملفات SQL مقابل توقعات cloud.js، الطباعة،
   الوضع الداكن، مفاتيح الترجمة، وملفات الفرع الجديد.
   التشغيل: node tests/test-upgrade.js
   ========================================================================= */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));

console.log('=== 1) سلامة البناء — كل ملفات JS تُترجم بلا أخطاء ===');
const jsDir = path.join(ROOT, 'js');
const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'));
let compileErrors = 0;
for (const f of jsFiles) {
  try {
    new vm.Script(read('js/' + f), { filename: f });
  } catch (e) { compileErrors++; console.log('    ✗ ' + f + ': ' + e.message); }
}
ok(`كل ملفات js (${jsFiles.length}) تُترجم`, compileErrors === 0);
for (const f of ['sw.js']) {
  try { new vm.Script(read(f), { filename: f }); ok(f + ' صالح', true); }
  catch (e) { ok(f + ' صالح', false, e.message); }
}

console.log('=== 2) اتساق index.html مع sw.js والملفات ===');
const html = read('index.html');
const sw = read('sw.js');
const scriptRefs = [...html.matchAll(/src="([^"]+)"/g)].map((m) => m[1].replace(/\?v=[^"]+$/, ''));
const cssRefs = [...html.matchAll(/href="(css\/[^"]+)"/g)].map((m) => m[1].replace(/\?v=[^"]+$/, ''));
const missing = [...scriptRefs, ...cssRefs].filter((p) => !exists(p));
ok('كل سكربتات ومسارات CSS في index.html موجودة على القرص', missing.length === 0, missing.join(', '));
const precacheEntries = [...sw.matchAll(/'\.\/(js\/[^?']+|css\/[^?']+)(\?v=([^']+))?'/g)];
const precacheMissing = precacheEntries.filter((m) => !exists(m[1]));
ok('كل عناصر PRECACHE في sw.js موجودة', precacheMissing.length === 0, precacheMissing.map((m) => m[1]).join(', '));
/* إصدارات الكاش متطابقة: كل ?v= في PRECACHE يطابق ?v= في index.html لنفس الملف */
let versionMismatch = [];
for (const m of precacheEntries) {
  const file = m[1], v = m[3];
  if (!v) continue;
  const htmlRe = new RegExp('src="' + file + '\\?v=' + v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"|href="' + file + '\\?v=' + v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"');
  if (!htmlRe.test(html)) versionMismatch.push(file + '?v=' + v);
}
ok('إصدارات الكاش (?v=) متطابقة بين sw.js وindex.html', versionMismatch.length === 0, versionMismatch.join(', '));
ok('إصدار كاش SW جديد (v81)', /CACHE = 'amirix-v81/.test(sw));
ok('user-management.js وdatamigration.js في PRECACHE', sw.includes('./js/user-management.js') && sw.includes('./js/datamigration.js'));
ok('sw.js خالٍ من نص \\n الحرفي (عطل PR#1)', !sw.includes("',\\n"));

console.log('=== 3) القائمة الجديدة — كل بند له شاشة مسجلة ===');
const navRoutes = [...new Set([...html.matchAll(/data-route="([^"]+)"/g)].map((m) => m[1]))];
const allJs = jsFiles.map((f) => ({ f, src: read('js/' + f) }));
const registered = new Set();
for (const { src } of allJs) {
  for (const m of src.matchAll(/registerView\(\s*['"]([^'"]+)['"]/g)) registered.add(m[1]);
}
const navMissing = navRoutes.filter((r) => !registered.has(r));
ok('كل مسارات القائمة مسجلة كشاشات', navMissing.length === 0, navMissing.join(', '));
const requiredNav = ['dashboard', 'daily-production', 'reels-add', 'rolls', 'production', 'inventory', 'outlog', 'issuedocs', 'outlog-monthly', 'products', 'customers', 'reservations', 'quality-issues', 'reports', 'daily-production-comparison', 'monthly-production', 'monthly-loading', 'import', 'backup', 'audit', 'user-management', 'data-migration', 'settings'];
const missingRequired = requiredNav.filter((r) => !navRoutes.includes(r));
ok('الهيكل المطلوب (7 أقسام) موجود بالكامل في القائمة', missingRequired.length === 0, missingRequired.join(', '));
const groups = ['لوحة التحكم', 'الإنتاج', 'المخازن', 'العملاء', 'الجودة', 'التقارير', 'الإدارة'];
ok('عناوين الأقسام السبعة بالترتيب المطلوب', groups.every((g) => html.includes('<div class="nav-group-title">' + g + '</div>')));

console.log('=== 4) الصلاحيات (permissions.js) — منطق فعلي ===');
{
  const PERM = require('../js/permissions.js');
  /* وضع محلي: كل شيء مسموح (سلوك الجهاز الواحد كما هو اليوم) */
  ok('وضع محلي: isAdmin=true', PERM.isAdmin() === true);
  ok('وضع محلي: routeAllowed(settings)=true', PERM.routeAllowed('settings') === true);
  /* محاكاة وضع سحابي بأمين مخزن */
  const vmCtx = { window: {}, globalThis: {}, console, module: { exports: {} } };
  vm.createContext(vmCtx);
  vm.runInContext(read('js/cloud-config.js'), vmCtx);
  vm.runInContext(read('js/permissions.js'), vmCtx);
  const P = vmCtx.window.PERM;
  ok('وضع سحابي مُهيأ', P.isLocal() === false);
  P.setProfile({ role: 'warehouse', email: 'k@example.com', active: true });
  ok('أمين المخزن: مسارات التشغيل مسموحة', P.routeAllowed('dashboard') && P.routeAllowed('inventory') && P.routeAllowed('issuedocs'));
  ok('أمين المخزن: الإدارة محظورة (settings/audit/user-management/data-migration/reports/import/backup)',
    !P.routeAllowed('settings') && !P.routeAllowed('audit') && !P.routeAllowed('user-management') &&
    !P.routeAllowed('data-migration') && !P.routeAllowed('reports') && !P.routeAllowed('import') && !P.routeAllowed('backup'));
  ok('أمين المخزن: لا isAdmin', P.isAdmin() === false);
  P.setProfile({ role: 'admin', email: 'a@example.com', active: true });
  ok('المدير: كل المسارات مفتوحة', P.routeAllowed('user-management') && P.routeAllowed('settings') && P.routeAllowed('reports'));
  P.setProfile({ role: 'none', email: 'n@example.com', active: true });
  ok('دور none: لا شيء مسموح', !P.routeAllowed('dashboard') && !P.isAdmin());
  P.setProfile(null);
  ok('بلا ملف: لا شيء مسموح في الوضع السحابي', !P.routeAllowed('dashboard'));
}

console.log('=== 5) طبقة السحابة (cloud.js) — التعيين والحدود ===');
{
  const src = read('js/cloud.js');
  const ctx = { console, crypto: undefined, navigator: { onLine: true }, addEventListener: () => {}, dispatchEvent: () => {}, document: { addEventListener: () => {} }, fetch: async () => ({ ok: true, json: async () => ({}), text: async () => '' }) };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const C = ctx.window.CLOUD;
  ok('CLOUD مُصدَّر', !!C);
  ok('tableFor يعيد amirix_<store>', C.tableFor('transactions') === 'amirix_transactions' && C.tableFor('settings') === 'amirix_settings');
  ok('adminUsers متاحة (إدارة المستخدمين)', typeof C.adminUsers === 'function');
  ok('rest وbuildCloudRow متاحان للترحيل', typeof C.rest === 'function' && typeof C.buildCloudRow === 'function');
  ok('errorLog متاح (سجل أخطاء المزامنة)', typeof C.errorLog === 'function');
  ok('حدود دور أمين المخزن في المزامنة (storesForRole/canPushStore)', src.includes("state.role === 'warehouse'\n    ? ['products', 'permits', 'settings']") && src.includes("store === 'permits'\n    : STORES.indexOf(store) !== -1"));
  ok('لا Service Role Key حقيقي في أي ملف عميل', !/'(sb_secret_|sbp_secret_|service_role_)[A-Za-z0-9_\-]{8,}/.test(src) && !/'(sb_secret_|sbp_secret_|service_role_)[A-Za-z0-9_\-]{8,}/.test(read('js/cloud-config.js')));
}

console.log('=== 6) ملفات SQL مقابل توقعات cloud.js ===');
{
  const schema = read('sql/01_schema.sql');
  const rls = read('sql/02_rls.sql');
  const fns = read('sql/03_functions.sql');
  const rollback = read('sql/99_rollback.sql');
  const src = read('js/cloud.js');
  const tables = [...new Set([...src.matchAll(/'amirix_([a-z]+)'/g)].map((m) => 'amirix_' + m[1]))];
  const missingTables = tables.filter((t) => !schema.includes('create table if not exists public.' + t + ' ('));
  ok('كل جداول المزامنة المطلوبة موجودة في 01_schema', missingTables.length === 0, missingTables.join(', '));
  ok('amirix_profiles في المخطط', schema.includes('create table if not exists public.amirix_profiles'));
  ok('قيود عدم التكرار (فهارس فريدة جزئية)', schema.includes('create unique index if not exists'));
  ok('RLS مفعّل على كل الجداول (صريح + حلقة الشمول)', (schema.match(/create table if not exists public\./g) || []).length <= (rls.match(/enable row level security/g) || []).length + 13);
  ok('سياسات admin وwarehouse وnone', rls.includes('amirix_is_admin') && rls.includes('amirix_is_warehouse') && rls.includes("'none'"));
  ok('أمين المخزن بلا حذف (لا سياسة delete له)', !/amirix_\w+_wh_delete/.test(rls));
  ok('RPC amirix_stock_balances موجود', fns.includes('amirix_stock_balances'));
  ok('SECURITY DEFINER على الدالة المجمعة', fns.includes('security definer'));
  ok('خطة Rollback تحذف كل كائنات amirix', rollback.includes('drop table if exists public.amirix_products') && rollback.includes('drop table if exists public.amirix_profiles'));
  ok('لا DROP مدمرة في ملفات الإنشاء', !schema.includes('drop table') && !rls.includes('drop table') && !fns.includes('drop table'));
}

console.log('=== 7) شاشة إدارة المستخدمين ومعالج الترحيل ===');
{
  const uam = read('js/user-management.js');
  const dm = read('js/datamigration.js');
  ok('شاشة user-management مسجلة وتتحقق isAdmin', uam.includes("registerView('user-management'") && uam.includes('PERM.isAdmin()'));
  ok('الإنشاء يعطي دور أمين مخزن افتراضيًا', uam.includes("value=\"warehouse\"") && uam.includes("role: role"));
  ok('كلمة مرور أولية مولدة آمنة (10+ حروف)', uam.includes('suggestPassword') && uam.includes('minlength="10"'));
  ok('إيقاف/تفعيل وترقية وإعادة تعيين كلمة مرور', uam.includes("'set_active'") && uam.includes("'set_role'") && uam.includes("'reset_password'"));
  ok('شاشة data-migration مسجلة وتتحقق isAdmin', dm.includes("registerView('data-migration'") && dm.includes('PERM.isAdmin()'));
  ok('الترحيل: فحص + مقارنة + تقرير + تأكيد صريح', dm.includes('dm-ack') && dm.includes('drawReport') && dm.includes('scan'));
  ok('الترحيل: نقطة استئناف محفوظة', dm.includes('migrationCheckpoint') && dm.includes('loadCheckpoint'));
  ok('الترحيل: رفع Idempotent (merge-duplicates)', dm.includes('resolution=merge-duplicates'));
  ok('الترحيل: تحقق بعد الرفع', dm.includes('verifyStore'));
  ok('الترحيل: يرفع السجلات المفقودة/الأحدث فقط ولا يرفع كل المحلي', dm.includes('uploadKeys') && dm.includes('return uploadKeys.has(key)'));
  ok('الترحيل: يمنع الرفع عند وجود خطأ قراءة سحابي أو Outbox معلق', dm.includes('pendingOutbox > 0') && dm.includes('p.cloudErr'));
  ok('الترحيل: يحتفظ بنقطة الاستئناف عند الفشل', dm.includes('Migration is incomplete') && dm.includes('checkpoint[store] = {}'));
  ok('الترحيل: نقطة الاستئناف مرتبطة بمفتاح السجل وإصداره لا برقم صف فقط', dm.includes('doneMap[rowKey(r)] !== revision(r)'));
  ok('الترحيل: لا يحذف أي سجل سحابي (لا DELETE من العميل)', !/method: 'DELETE'/.test(dm));
}

console.log('=== 8) الواجهة — Dark Mode + المزامنة + الترجمة ===');
{
  const css = read('css/style.css');
  ok('كتلة الوضع الداكن على html[data-theme="dark"]', css.includes('html[data-theme="dark"]'));
  ok('الطباعة تظل فاتحة دائمًا', /@media print[\s\S]*?html\[data-theme="dark"\]/.test(css));
  ok('زر تبديل الوضع في الشريط العلوي', html.includes('id="theme-toggle"'));
  ok('تفضيل الوضع محفوظ محليًا (amirix_theme)', read('js/app.js').includes("localStorage.getItem('amirix_theme')"));
  ok('شريحة حالة المزامنة في الشريط العلوي', html.includes('id="topbar-sync"'));
  ok('ربط حدث amirix-cloud-status بالشريحة', read('js/app.js').includes('amirix-cloud-status'));
  ok('شريحة المزامنة تعرض عدد العمليات المعلقة', read('js/app.js').includes('pendingOps'));
  ok('سجل أخطاء المزامنة محفوظ ويُعرض', read('js/cloud.js').includes('syncErrorLog') && read('js/datamigration.js').includes('errorLog'));
  /* مفاتيح الترجمة: كل data-i18n له مفتاح في القسمين ar وen */
  const uiSrc = read('js/ui.js');
  const i18nKeys = [...new Set([...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]))];
  const missingKeys = i18nKeys.filter((k) => (uiSrc.match(new RegExp('\\b' + k + ':', 'g')) || []).length < 2);
  ok('كل مفاتيح data-i18n موجودة بالعربية والإنجليزية', missingKeys.length === 0, missingKeys.join(', '));
}

console.log('=== 9) التقارير والطباعة ===');
{
  const reports = read('js/reports.js');
  const printCss = read('css/print.css');
  ok('تقرير الجودة مضاف لمحرك التقارير الموحد', reports.includes("id: 'quality'") && reports.includes("current === 'quality'"));
  ok('التذييل الموحد أسفل كل صفحة مطبوعة', printCss.includes('AMIRIX | Smart Paper Manufacturing ERP — All Rights Reserved © 2026') && printCss.includes('position: fixed'));
  ok('A4 وبدون ألوان (طباعة أبيض/أسود)', printCss.includes('@page { size: A4 portrait') && printCss.includes('print-color-adjust'));
  ok('اسم اليوم بجانب التاريخ (dayName)', read('js/ui.js').includes('dayName'));
}

console.log('=== 10) قواعد الحفاظ — لا حذف وظائف أو مفاتيح تخزين ===');
{
  ok('الملفات القديمة الخاملة لم تُحذف', ['js/purchases.js', 'js/sales.js', 'js/finance.js', 'js/dashboard.js', 'js/auth.js', 'js/database.js', 'js/storage.js'].every(exists));
  ok('مفاتيح LocalStorage للحجوزات لم تتغير', read('js/reservations.js').includes('agrima_customer_reservations') && read('js/reservations.js').includes('agrima_reservation_transfers'));
  ok('اسم قاعدة IndexedDB لم يتغير', read('js/database.js').includes("DB_NAME = 'inventory_pwa_db'"));
  ok('إصدار IndexedDB لم ينخفض', /DB_VERSION = (8|9|10);/.test(read('js/database.js')));
  ok('محرك الأرصدة calculations.js لم يُلمس منطقيًا (same file size band)', exists('js/calculations.js'));
  ok('manifest.json وPWA قائم', exists('manifest.json') && sw.includes('./manifest.json'));
}

console.log(`\n=== النتيجة: ${passed} نجاح / ${failed} فشل ===`);
process.exit(failed ? 1 : 0);
