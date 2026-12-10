/* =========================================================================
   AMIRIX — 02_rls.sql (v80)
   تفعيل Row Level Security على كل الجداول مع سياسات الدورين:
     admin     → كل شيء على كل الجداول (إدارة المستخدمين + المزامنة الكاملة)
     warehouse → القراءة: products / permits / settings (أرصدة ومستنداته)
                 الكتابة: permits فقط (أذون الصرف) — بلا حذف
                 لا يرى transactions/rolls/reels/audit إطلاقًا (الخصوصية
                 والأرصدة تصل عبر amirix_stock_balances الآمنة)
     none      → لا شيء (حساب بلا صلاحية لا يقرأ ولا يكتب شيئًا)
   آمن لإعادة التشغيل — يعيد تعريف الدوال والسياسات دون حذف بيانات.
   ========================================================================= */

-- 1) دوال الدور (SECURITY DEFINER لتفادي الاستدعاء العودي على نفس الجدول) --
create or replace function public.amirix_current_role()
returns text
language sql stable security definer set search_path = public as $$
  select role from public.amirix_profiles
  where user_id = (select auth.uid()) and active = true
$$;

create or replace function public.amirix_is_admin()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.amirix_current_role() = 'admin', false)
$$;

create or replace function public.amirix_is_warehouse()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.amirix_current_role() = 'warehouse', false)
$$;


revoke all on function public.amirix_current_role() from public, anon;
revoke all on function public.amirix_is_admin() from public, anon;
revoke all on function public.amirix_is_warehouse() from public, anon;
grant execute on function public.amirix_current_role() to authenticated;
grant execute on function public.amirix_is_admin() to authenticated;
grant execute on function public.amirix_is_warehouse() to authenticated;

-- 2) amirix_profiles ------------------------------------------------------
alter table public.amirix_profiles enable row level security;
drop policy if exists amirix_profiles_admin_all on public.amirix_profiles;
drop policy if exists amirix_profiles_self_read on public.amirix_profiles;

drop policy if exists amirix_profiles_select on public.amirix_profiles;
create policy amirix_profiles_select on public.amirix_profiles
  for select using (
    user_id = (select auth.uid()) or public.amirix_is_admin()
  );

drop policy if exists amirix_profiles_admin_insert on public.amirix_profiles;
create policy amirix_profiles_admin_insert on public.amirix_profiles
  for insert with check (public.amirix_is_admin());

drop policy if exists amirix_profiles_admin_update on public.amirix_profiles;
create policy amirix_profiles_admin_update on public.amirix_profiles
  for update using (public.amirix_is_admin())
  with check (public.amirix_is_admin());

drop policy if exists amirix_profiles_admin_delete on public.amirix_profiles;
create policy amirix_profiles_admin_delete on public.amirix_profiles
  for delete using (public.amirix_is_admin());

-- 3) قاعدة عامة: admin يملك كل جداول المزامنة، warehouse حسب الجدول --------
do $$
declare t text;
begin
  foreach t in array array[
    'amirix_products','amirix_transactions','amirix_rolls','amirix_reels',
    'amirix_permits','amirix_customers','amirix_suppliers','amirix_purchases',
    'amirix_receives','amirix_supreturns','amirix_qualityissues','amirix_audit',
    'amirix_settings'
  ] loop
    execute format('alter table public.%I enable row level security', t);

    -- admin: كل العمليات
    execute format('drop policy if exists %I on public.%I', t || '_admin_all', t);
    execute format('create policy %I on public.%I for all using (public.amirix_is_admin()) with check (public.amirix_is_admin())', t || '_admin_all', t);

    -- warehouse: قراءة الجداول التشغيلية المسموحة فقط
    if t in ('amirix_products', 'amirix_permits', 'amirix_settings') then
      execute format('drop policy if exists %I on public.%I', t || '_wh_select', t);
      if t = 'amirix_permits' then
        execute format('create policy %I on public.%I for select using (public.amirix_is_warehouse() and deleted = false and (doc_date is null or doc_date >= current_date - 1))', t || '_wh_select', t);
      else
        execute format('create policy %I on public.%I for select using (public.amirix_is_warehouse() and deleted = false)', t || '_wh_select', t);
      end if;
    end if;
  end loop;
end $$;

-- Remove legacy permissive staff policies before applying the narrower role model.
drop policy if exists amirix_products_staff_read on public.amirix_products;
drop policy if exists amirix_transactions_recent_read on public.amirix_transactions;
drop policy if exists amirix_permits_recent_read on public.amirix_permits;
drop policy if exists amirix_permits_warehouse_insert on public.amirix_permits;
drop policy if exists amirix_permits_warehouse_update on public.amirix_permits;
drop policy if exists amirix_settings_staff_read on public.amirix_settings;
drop policy if exists amirix_audit_staff_insert on public.amirix_audit;
do $$ begin
  if to_regclass('public.amirix_tombstones') is not null then
    execute 'drop policy if exists amirix_tombstones_staff_insert on public.amirix_tombstones';
  end if;
end $$;

-- 4) warehouse: كتابة مسودات أذون الصرف الخاصة به فقط (إضافة/تعديل، بلا حذف)
drop policy if exists amirix_permits_wh_insert on public.amirix_permits;
create policy amirix_permits_wh_insert on public.amirix_permits
  for insert with check (public.amirix_is_warehouse() and status = 'draft' and deleted = false and updated_by = (select auth.uid()));

drop policy if exists amirix_permits_wh_update on public.amirix_permits;
create policy amirix_permits_wh_update on public.amirix_permits
  for update using (public.amirix_is_warehouse() and status = 'draft' and updated_by = (select auth.uid()))
  with check (public.amirix_is_warehouse() and status = 'draft' and deleted = false and updated_by = (select auth.uid()));

-- لا توجد سياسة delete لصلاحية warehouse على أي جدول → الحذف للمدير فقط.

-- 5) ملاحظات أمان ---------------------------------------------------------
-- • Service Role Key يُستخدم حصرًا داخل Edge Function amirix-user-admin
--   ويتجاوز RLS بطبيعته — لا يُكتب في أي ملف عميل أبدًا.
-- • المدير يبني الحسابات عبر الدالة السحابية؛ لا يوجد تسجيل ذاتي مفتوح
--   (انتبه: لو فُتح sign-up العام في لوحة Supabase فسينشأ ملف بدور 'none'
--   لا يستطيع الدخول — آمن، لكن يفضل إبقاء التسجيل الذاتي معطلًا).
-- • كل الاستدعاءات REST من التطبيق تحمل JWT المستخدم، فتُطبق هذه السياسات.
