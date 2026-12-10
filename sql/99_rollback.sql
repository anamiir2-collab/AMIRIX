/* =========================================================================
   AMIRIX — 99_rollback.sql (v80) — خطة التراجع الكاملة
   -------------------------------------------------------------------------
   يتراجع عن كل ما أنشأته 01_schema.sql + 02_rls.sql + 03_functions.sql
   **دون لمس أي بيانات تشغيلية في بقية المشروع** (جداول amirix_* فقط هي
   كائنات هذا النظام السحابي).
   تحذير: تنفيذه يحذف البيانات التي رُفعت للسحابة داخل جداول amirix_* —
   البيانات المحلية على الأجهزة لا تتأثر إطلاقًا، ويمكن إعادة الترحيل.
   النسخ الاحتياطي قبل أي تغيير جوهري: من لوحة Supabase →
   Database → Backups، أو pg_dump للمشروع (إن توفر CLI).
   ========================================================================= */

-- 1) الدوال والمشغِّلات (Triggers)
drop function if exists public.amirix_keeper_balances();
drop function if exists public.amirix_stock_balances();
drop function if exists public.amirix_is_admin();
drop function if exists public.amirix_is_warehouse();
drop function if exists public.amirix_current_role();
drop trigger if exists trg_amirix_on_auth_user_created on auth.users;
drop function if exists public.amirix_handle_new_user();
drop trigger if exists trg_amirix_profiles_updated on public.amirix_profiles;

-- 2) جداول المزامنة (ترتيب الأبناء أولًا بسبب المفاتيح المرجعية)
drop table if exists public.amirix_receives;
drop table if exists public.amirix_supreturns;
drop table if exists public.amirix_purchases;
drop table if exists public.amirix_suppliers;
drop table if exists public.amirix_qualityissues;
drop table if exists public.amirix_audit;
drop table if exists public.amirix_settings;
drop table if exists public.amirix_customers;
drop table if exists public.amirix_permits;
drop table if exists public.amirix_reels;
drop table if exists public.amirix_rolls;
drop table if exists public.amirix_transactions;
drop table if exists public.amirix_products;
drop table if exists public.amirix_profiles;

-- ملاحظة: لا توجد أي كائنات أخرى أنشأها هذا الترقية — جداول بقية المشروع
-- خارج نطاق AMIRIX Cloud ولا يجب حذفها.
