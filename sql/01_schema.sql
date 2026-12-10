/* =========================================================================
   AMIRIX — 01_schema.sql (v80)
   المخطط السحابي الكامل المطابق حرفيًا لطبقة المزامنة js/cloud.js.
   آمن لإعادة التشغيل (كل العبارات IF NOT EXISTS / OR REPLACE).
   لا يحذف ولا يعدّل أي كائن قائم — ترحيل إضافي بحت (no destructive DDL).
   ========================================================================= */

-- 0) امتدادات ------------------------------------------------------------
create extension if not exists "pgcrypto";

-- 1) ملفات المستخدمين -----------------------------------------------------
create table if not exists public.amirix_profiles (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  email      text,
  full_name  text,
  role       text not null default 'none'
             check (role in ('admin', 'warehouse', 'none')),
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- عمود updated_at تلقائي على الملفات
create or replace function public.amirix_set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists trg_amirix_profiles_updated on public.amirix_profiles;
create trigger trg_amirix_profiles_updated
  before update on public.amirix_profiles
  for each row execute function public.amirix_set_updated_at();

-- ملف جديد تلقائيًا مع أي حساب Auth جديد (دور 'none' — لا دخول قبل تعيينه)
create or replace function public.amirix_handle_new_user()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.amirix_profiles (user_id, email, full_name, role, active)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    'none',
    true
  )
  on conflict (user_id) do update
    set email = excluded.email,
        full_name = case when excluded.full_name <> ''
                         then excluded.full_name else public.amirix_profiles.full_name end;
  return new;
end $$;

drop trigger if exists trg_amirix_on_auth_user_created on auth.users;
create trigger trg_amirix_on_auth_user_created
  after insert on auth.users
  for each row execute function public.amirix_handle_new_user();

-- 2) جداول المزامنة -------------------------------------------------------
-- القاسم المشترك: sid (المعرّف المستقر للجهاز) + payload (السجل الكامل كما
-- يفهمه التطبيق) + updated_at (مؤشر السحب) + deleted (حذف ناعم عبر الأجهزة).
-- الأعمدة المطبوعة (typed) موجودة للفهرسة وفرض عدم التكرار على مستوى القاعدة.

create table if not exists public.amirix_products (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  combo      text,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_transactions (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  doc_date   date,
  permit_no  integer,
  fingerprint text,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_rolls (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  roll_no    integer,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_reels (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  roll_no    integer,
  reel_no    integer,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_permits (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  permit_no  integer,
  cls        text,
  status     text,
  doc_date   date,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_customers (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  name_key   text,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_suppliers (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  code       text,
  name_key   text,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_purchases (
  sid         uuid primary key,
  payload     jsonb not null,
  updated_at  timestamptz not null default now(),
  deleted     boolean not null default false,
  seq         integer,
  supplier_sid uuid references public.amirix_suppliers(sid) on delete set null,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_receives (
  sid         uuid primary key,
  payload     jsonb not null,
  updated_at  timestamptz not null default now(),
  deleted     boolean not null default false
);
create table if not exists public.amirix_supreturns (
  sid         uuid primary key,
  payload     jsonb not null,
  updated_at  timestamptz not null default now(),
  deleted     boolean not null default false,
  seq         integer,
  supplier_sid uuid references public.amirix_suppliers(sid) on delete set null,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_qualityissues (
  sid        uuid primary key,
  payload    jsonb not null,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_audit (
  sid        uuid primary key,
  payload    jsonb not null,
  at         timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
create table if not exists public.amirix_settings (
  key        text primary key,
  value      jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);

-- Additive compatibility for databases created by earlier AMIRIX cloud versions.
alter table public.amirix_products add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_transactions add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_rolls add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_reels add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_permits add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_customers add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_suppliers add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_purchases add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_receives add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_receives add column if not exists reel_sid uuid;
alter table public.amirix_receives add column if not exists purchase_sid uuid;
alter table public.amirix_supreturns add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_qualityissues add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_audit add column if not exists updated_by uuid default auth.uid();
alter table public.amirix_settings add column if not exists updated_by uuid default auth.uid();

-- 3) updated_at تلقائي على جداول المزامنة ---------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'amirix_products','amirix_transactions','amirix_rolls','amirix_reels',
    'amirix_permits','amirix_customers','amirix_suppliers','amirix_purchases',
    'amirix_receives','amirix_supreturns','amirix_qualityissues'
  ] loop
    execute format('drop trigger if exists trg_%s_updated on public.%I', t, t);
    execute format(
      'create trigger trg_%s_updated before update on public.%I
         for each row execute function public.amirix_set_updated_at()', t, t);
  end loop;
end $$;

-- 4) الفهارس --------------------------------------------------------------
-- فهرس السحب التسلسلي (pull بالترتيب الزمني) — أهم فهرس للأداء
create index if not exists idx_products_updated    on public.amirix_products (updated_at);
create index if not exists idx_transactions_updated on public.amirix_transactions (updated_at);
create index if not exists idx_rolls_updated       on public.amirix_rolls (updated_at);
create index if not exists idx_reels_updated       on public.amirix_reels (updated_at);
create index if not exists idx_permits_updated     on public.amirix_permits (updated_at);
create index if not exists idx_customers_updated   on public.amirix_customers (updated_at);
create index if not exists idx_suppliers_updated   on public.amirix_suppliers (updated_at);
create index if not exists idx_purchases_updated   on public.amirix_purchases (updated_at);
create index if not exists idx_receives_updated    on public.amirix_receives (updated_at);
create index if not exists idx_supreturns_updated  on public.amirix_supreturns (updated_at);
create index if not exists idx_qualityissues_updated on public.amirix_qualityissues (updated_at);
create index if not exists idx_audit_at            on public.amirix_audit (at);
create index if not exists idx_settings_updated    on public.amirix_settings (updated_at);

-- فهارس أعمدة التصفية المطبوعة (تسريع التقارير السحابية المستقبلية)
create index if not exists idx_transactions_doc_date on public.amirix_transactions (doc_date);
create index if not exists idx_transactions_fingerprint on public.amirix_transactions (fingerprint);
create index if not exists idx_reels_roll_no on public.amirix_reels (roll_no);
create index if not exists idx_permits_doc_date on public.amirix_permits (doc_date);
create index if not exists idx_customers_name_key on public.amirix_customers (name_key);
create index if not exists idx_purchases_supplier on public.amirix_purchases (supplier_sid);
create index if not exists idx_supreturns_supplier on public.amirix_supreturns (supplier_sid);

-- 5) قيود عدم التكرار (منع تكرار السجلات على مستوى قاعدة البيانات) ---------
-- فورية فقط حيث يفرضها التطبيق محليًا؛ الجزئية على غير المحذوف وحدها حتى
-- لا يمنع الحذف الناعم إعادة إنشاء نفس الصنف لاحقًا.
create unique index if not exists uq_products_combo
  on public.amirix_products (combo) where deleted = false and combo is not null;
create unique index if not exists uq_rolls_roll_no
  on public.amirix_rolls (roll_no) where deleted = false and roll_no is not null;
create unique index if not exists uq_reels_roll_reel
  on public.amirix_reels (roll_no, reel_no) where deleted = false and roll_no is not null and reel_no is not null;
create unique index if not exists uq_permits_cls_permit_no
  on public.amirix_permits (cls, permit_no) where deleted = false and permit_no is not null;
create unique index if not exists uq_customers_name_key
  on public.amirix_customers (name_key) where deleted = false and name_key is not null;
create unique index if not exists uq_suppliers_code
  on public.amirix_suppliers (code) where deleted = false and code is not null;
create unique index if not exists uq_suppliers_name_key
  on public.amirix_suppliers (name_key) where deleted = false and name_key is not null;
create unique index if not exists uq_purchases_seq
  on public.amirix_purchases (seq) where deleted = false and seq is not null;
create unique index if not exists uq_supreturns_seq
  on public.amirix_supreturns (seq) where deleted = false and seq is not null;
