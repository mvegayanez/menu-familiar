-- ============================================================
-- Menú semanal familiar · esquema Supabase
-- Pégalo entero en Supabase > SQL Editor > New query > Run
-- ============================================================
create extension if not exists pgcrypto;

create table if not exists public.households(
  id uuid primary key default gen_random_uuid(),
  name text not null,
  invite_code text unique not null default substr(md5(random()::text||clock_timestamp()::text),1,8),
  created_at timestamptz not null default now()
);
create table if not exists public.members(
  household_id uuid references public.households(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key(household_id,user_id)
);
create table if not exists public.docs(
  household_id uuid references public.households(id) on delete cascade,
  coll text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key(household_id,coll,id)
);

alter table public.households enable row level security;
alter table public.members enable row level security;
alter table public.docs enable row level security;

create or replace function public.is_member(h uuid) returns boolean
language sql security definer stable set search_path=public as $$
  select exists(select 1 from public.members where household_id=h and user_id=auth.uid())
$$;

drop policy if exists hh_select on public.households;
create policy hh_select on public.households for select using (public.is_member(id));
drop policy if exists mem_select on public.members;
create policy mem_select on public.members for select using (public.is_member(household_id));
drop policy if exists docs_all on public.docs;
create policy docs_all on public.docs for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));

-- Combina objetos JSON de forma recursiva (así dos personas editando a la vez no se pisan)
create or replace function public.jsonb_deep_merge(a jsonb,b jsonb) returns jsonb
language sql immutable as $$
  select case
    when jsonb_typeof(a)='object' and jsonb_typeof(b)='object' then
      coalesce((select jsonb_object_agg(k,
        case when a ? k and b ? k then public.jsonb_deep_merge(a->k,b->k)
             when b ? k then b->k else a->k end)
        from (select jsonb_object_keys(a) k union select jsonb_object_keys(b)) s),'{}'::jsonb)
    else b end
$$;

create or replace function public.merge_doc(p_h uuid,p_coll text,p_id text,p_patch jsonb) returns void
language plpgsql security definer set search_path=public as $$
begin
  if not public.is_member(p_h) then raise exception 'forbidden'; end if;
  insert into public.docs(household_id,coll,id,data) values(p_h,p_coll,p_id,p_patch)
  on conflict(household_id,coll,id) do update
    set data=public.jsonb_deep_merge(public.docs.data,excluded.data), updated_at=now();
end $$;

create or replace function public.create_household(p_name text) returns public.households
language plpgsql security definer set search_path=public as $$
declare h public.households;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  insert into public.households(name) values(coalesce(nullif(trim(p_name),''),'Mi familia')) returning * into h;
  insert into public.members(household_id,user_id) values(h.id,auth.uid());
  return h;
end $$;

create or replace function public.join_household(p_code text) returns public.households
language plpgsql security definer set search_path=public as $$
declare h public.households;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  select * into h from public.households where invite_code=lower(trim(p_code));
  if not found then raise exception 'codigo_invalido'; end if;
  insert into public.members(household_id,user_id) values(h.id,auth.uid()) on conflict do nothing;
  return h;
end $$;

create or replace function public.my_household() returns setof public.households
language sql security definer stable set search_path=public as $$
  select h.* from public.households h join public.members m on m.household_id=h.id
  where m.user_id=auth.uid() order by m.created_at limit 1
$$;

grant execute on function public.merge_doc(uuid,text,text,jsonb) to authenticated;
grant execute on function public.create_household(text) to authenticated;
grant execute on function public.join_household(text) to authenticated;
grant execute on function public.my_household() to authenticated;
grant execute on function public.is_member(uuid) to authenticated;
revoke execute on function public.merge_doc(uuid,text,text,jsonb) from anon;
revoke execute on function public.create_household(text) from anon;
revoke execute on function public.join_household(text) from anon;

-- Tiempo real
alter table public.docs replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- Consulta ligera para el "keepalive" de GitHub Actions (evita la pausa por inactividad)
create or replace function public.ping() returns int language sql stable as $$ select 1 $$;
grant execute on function public.ping() to anon, authenticated;
