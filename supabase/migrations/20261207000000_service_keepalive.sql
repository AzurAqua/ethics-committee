create table if not exists public.service_keepalive (
  id integer primary key check (id = 1),
  updated_at timestamptz not null default now()
);

insert into public.service_keepalive (id) values (1) on conflict do nothing;

alter table public.service_keepalive enable row level security;
revoke all on public.service_keepalive from public, anon, authenticated;
grant select on public.service_keepalive to anon;
drop policy if exists keepalive_read on public.service_keepalive;
create policy keepalive_read on public.service_keepalive for select to anon using (id = 1);
