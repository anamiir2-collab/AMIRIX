/* =========================================================================
   AMIRIX — 03_functions.sql
   RPC aggregate used by warehouse clients. Return signature intentionally
   matches the already-deployed function (gsm TEXT), so CREATE OR REPLACE is
   compatible with existing AMIRIX databases. SECURITY DEFINER is guarded by
   an explicit active-role check; role=none and inactive users receive no rows.
   ========================================================================= */
create or replace function public.amirix_stock_balances()
returns table (quality text, gsm text, "size" text, add_qty numeric, out_qty numeric)
language sql stable security definer set search_path = public as $$
  select
    payload ->> 'quality' as quality,
    payload ->> 'gsm' as gsm,
    payload ->> 'size' as "size",
    coalesce(sum(coalesce(nullif(payload ->> 'addQty', '')::numeric, 0)), 0) as add_qty,
    coalesce(sum(coalesce(nullif(payload ->> 'outQty', '')::numeric, 0)), 0) as out_qty
  from public.amirix_transactions
  where deleted = false
    and public.amirix_current_role() in ('admin', 'warehouse')
  group by 1, 2, 3
  having coalesce(sum(coalesce(nullif(payload ->> 'addQty', '')::numeric, 0)), 0) <> 0
      or coalesce(sum(coalesce(nullif(payload ->> 'outQty', '')::numeric, 0)), 0) <> 0
$$;

revoke all on function public.amirix_stock_balances() from public, anon;
grant execute on function public.amirix_stock_balances() to authenticated;
