-- ============================================================
-- TEDx Club Registration & Offline Check-In Schema (Supabase)
-- Paste and run this in your Supabase Dashboard -> SQL Editor
-- ============================================================

-- 1. Attendees Table (Registration & Ticket Records)
create table if not exists public.attendees (
  id text primary key,
  full_name text not null,
  email text not null unique,
  phone text not null,
  organization text default '',
  department_year text default '',
  student_enrollment_number text default '',
  notes text default '',
  created_at timestamptz not null default now()
);

alter table public.attendees
  add column if not exists student_enrollment_number text default '';

-- 2. Check-ins Table (Attendance Records synced from Volunteer Phones)
create table if not exists public.checkins (
  attendee_id text primary key references public.attendees(id) on delete cascade,
  attendee_name text not null,
  volunteer_id text not null,
  station text default 'Main Gate',
  scanned_at timestamptz not null,
  synced_at timestamptz not null default now()
);

-- Helpful indexes
create index if not exists idx_attendees_email on public.attendees (lower(email));
create index if not exists idx_checkins_scanned_at on public.checkins (scanned_at desc);
create index if not exists idx_checkins_volunteer on public.checkins (volunteer_id);

-- 3. Combined Admin Reporting View
create or replace view public.attendance_report as
select
  a.id as ticket_id,
  a.full_name,
  a.email,
  a.phone,
  a.organization,
  a.department_year,
  a.notes,
  a.created_at as registered_at,
  (c.attendee_id is not null) as checked_in,
  c.volunteer_id,
  c.station,
  c.scanned_at,
  c.synced_at,
  a.student_enrollment_number
from public.attendees a
left join public.checkins c on c.attendee_id = a.id
order by a.created_at desc;

-- 4. Row Level Security (RLS)
alter table public.attendees enable row level security;
alter table public.checkins enable row level security;

-- Drop existing policies if re-running script
drop policy if exists "Allow anon read attendees" on public.attendees;
drop policy if exists "Allow anon register attendees" on public.attendees;
drop policy if exists "Allow anon delete attendees" on public.attendees;
drop policy if exists "Allow anon read checkins" on public.checkins;
drop policy if exists "Allow anon insert checkins" on public.checkins;
drop policy if exists "Allow anon delete checkins" on public.checkins;

-- Policies for static frontend using Supabase Anon Key
create policy "Allow anon read attendees"
  on public.attendees for select
  to anon, authenticated
  using (true);

create policy "Allow anon register attendees"
  on public.attendees for insert
  to anon, authenticated
  with check (true);

create policy "Allow anon delete attendees"
  on public.attendees for delete
  to anon, authenticated
  using (true);

create policy "Allow anon read checkins"
  on public.checkins for select
  to anon, authenticated
  using (true);

create policy "Allow anon insert checkins"
  on public.checkins for insert
  to anon, authenticated
  with check (true);

create policy "Allow anon delete checkins"
  on public.checkins for delete
  to anon, authenticated
  using (true);
