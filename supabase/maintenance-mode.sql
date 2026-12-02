-- CNTN maintenance mode
-- Run this migration AFTER supabase/phase2.sql. It preserves member/status/history rows.
-- The first existing member named YOUR_ADMIN_NICKNAME is granted the maintenance toggle. Additional admins
-- must be added explicitly by a trusted database administrator.

create table if not exists public.maintenance_settings (
  group_id uuid primary key references public.groups(id) on delete cascade,
  enabled boolean not null default false,
  message text not null default 'The app is temporarily under maintenance. Please check back soon.',
  updated_at timestamptz not null default now(),
  updated_by uuid references public.members(id) on delete set null
);

create table if not exists public.maintenance_admins (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references public.members(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

insert into public.maintenance_settings (group_id)
select id from public.groups
on conflict (group_id) do nothing;

do $$
begin
  if not exists (
    select 1 from public.members
    where lower(trim(display_name)) = 'your_admin_nickname'
  ) then
    raise exception 'No existing CNTN member named YOUR_ADMIN_NICKNAME was found. Add the intended admin explicitly before enabling maintenance mode.';
  end if;
end $$;

insert into public.maintenance_admins (group_id, user_id)
select group_id, id
from public.members
where lower(trim(display_name)) = 'your_admin_nickname'
order by created_at asc
limit 1
on conflict (group_id, user_id) do nothing;

alter table public.maintenance_settings enable row level security;
alter table public.maintenance_admins enable row level security;

revoke all on public.maintenance_settings, public.maintenance_admins from anon;
grant select, update on public.maintenance_settings to authenticated;
grant select on public.maintenance_admins to authenticated;

create or replace function private.is_maintenance_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.maintenance_admins a
    where a.user_id = (select auth.uid())
      and a.group_id = (select private.my_group_id())
  )
$$;

create or replace function private.is_maintenance_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select s.enabled from public.maintenance_settings s
    where s.group_id = (select private.my_group_id())
  ), false)
$$;

revoke all on function private.is_maintenance_admin() from public, anon;
revoke all on function private.is_maintenance_enabled() from public, anon;
grant execute on function private.is_maintenance_admin() to authenticated;
grant execute on function private.is_maintenance_enabled() to authenticated;

create policy "members can read gang maintenance state"
on public.maintenance_settings for select to authenticated
using (group_id = (select private.my_group_id()));

create policy "maintenance admins can update maintenance state"
on public.maintenance_settings for update to authenticated
using (group_id = (select private.my_group_id()) and (select private.is_maintenance_admin()))
with check (group_id = (select private.my_group_id()) and (select private.is_maintenance_admin()));

create policy "members can read their admin grant"
on public.maintenance_admins for select to authenticated
using (user_id = (select auth.uid()) and group_id = (select private.my_group_id()));

-- Enforce the pause in Supabase itself, not only in the React screen.
drop policy if exists "members can insert own status" on public.status_updates;
create policy "members can insert own status"
on public.status_updates for insert to authenticated
with check (
  member_id = (select auth.uid())
  and group_id = (select private.my_group_id())
  and not (select private.is_maintenance_enabled())
);

drop policy if exists "members can update own status" on public.status_updates;
create policy "members can update own status"
on public.status_updates for update to authenticated
using (
  member_id = (select auth.uid())
  and group_id = (select private.my_group_id())
  and not (select private.is_maintenance_enabled())
)
with check (
  member_id = (select auth.uid())
  and group_id = (select private.my_group_id())
  and not (select private.is_maintenance_enabled())
);

drop policy if exists "members can post gang announcements" on public.announcements;
create policy "members can post gang announcements"
on public.announcements for insert to authenticated
with check (
  member_id = (select auth.uid())
  and group_id = (select private.my_group_id())
  and kind in ('assemble','status')
  and char_length(message) <= 280
  and not (select private.is_maintenance_enabled())
);
