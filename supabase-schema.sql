-- ============================================================
-- TEDx Club Registration & Offline Check-In Schema
-- Run in the Supabase SQL Editor. Re-running applies migrations.
-- ============================================================

create table if not exists public.attendees (
  id text primary key,
  full_name text not null,
  email text not null,
  phone text not null,
  organization text default '',
  department_year text default '',
  student_enrollment_number text default '',
  notes text default '',
  created_at timestamptz not null default now()
);

alter table public.attendees
  add column if not exists student_enrollment_number text default '';

do $$
begin
  if exists (
    select 1
    from public.attendees
    group by lower(btrim(id))
    having count(*) > 1
  ) then
    raise exception 'Duplicate normalized attendee IDs exist. Resolve them before applying unique indexes.';
  end if;

  if exists (
    select 1
    from public.attendees
    group by lower(btrim(email))
    having count(*) > 1
  ) then
    raise exception 'Duplicate normalized attendee emails exist. Resolve them before applying unique indexes.';
  end if;

  if exists (
    select 1
    from public.attendees
    where nullif(btrim(student_enrollment_number), '') is not null
    group by lower(btrim(student_enrollment_number))
    having count(*) > 1
  ) then
    raise exception 'Duplicate student enrollment numbers exist. Resolve them before applying unique indexes.';
  end if;
end
$$;

create unique index if not exists attendees_id_normalized_uidx
  on public.attendees (lower(btrim(id)));

create unique index if not exists attendees_email_normalized_uidx
  on public.attendees (lower(btrim(email)));

create unique index if not exists attendees_sen_normalized_uidx
  on public.attendees (lower(btrim(student_enrollment_number)))
  where nullif(btrim(student_enrollment_number), '') is not null;

create table if not exists public.checkins (
  event_id text not null default 'tedx-club-december-2026',
  attendee_id text not null references public.attendees(id) on delete cascade,
  attendee_name text not null,
  volunteer_id text not null,
  station text default 'Main Gate',
  scanned_at timestamptz not null,
  synced_at timestamptz not null default now(),
  is_active boolean not null default true,
  revision bigint not null default 0,
  operation_id uuid,
  deletion_operation_id uuid,
  deleted_at timestamptz,
  primary key (event_id, attendee_id)
);

alter table public.checkins
  add column if not exists event_id text not null default 'tedx-club-december-2026',
  add column if not exists is_active boolean not null default true,
  add column if not exists revision bigint not null default 0,
  add column if not exists operation_id uuid,
  add column if not exists deletion_operation_id uuid,
  add column if not exists deleted_at timestamptz;

-- Older deployments used attendee_id alone as the primary key. Replace it
-- with the event/student pair so a student can attend separate events.
do $$
declare
  v_constraint text;
  v_definition text;
begin
  select conname, pg_get_constraintdef(oid)
    into v_constraint, v_definition
  from pg_constraint
  where conrelid = 'public.checkins'::regclass
    and contype = 'p';

  if v_constraint is not null
     and v_definition <> 'PRIMARY KEY (event_id, attendee_id)' then
    execute format('alter table public.checkins drop constraint %I', v_constraint);
    v_constraint := null;
  end if;

  if v_constraint is null then
    alter table public.checkins
      add constraint checkins_event_attendee_pkey primary key (event_id, attendee_id);
  end if;
end
$$;

create table if not exists public.registration_operations (
  operation_id uuid primary key,
  requested_id text not null,
  normalized_email text not null,
  normalized_sen text,
  response jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.checkin_operations (
  operation_id uuid primary key,
  event_id text not null,
  attendee_id text not null,
  operation_type text not null check (operation_type in ('CHECK_IN', 'DELETE')),
  expected_revision bigint not null,
  response jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.attendee_deletion_operations (
  operation_id uuid primary key,
  attendee_id text not null,
  response jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.attendee_deletion_tombstones (
  attendee_id text primary key,
  normalized_email text,
  normalized_sen text,
  deleted_at timestamptz not null default now()
);

alter table public.attendee_deletion_tombstones
  alter column normalized_email drop not null;

create index if not exists idx_checkins_active_event_scanned
  on public.checkins (event_id, scanned_at desc)
  where is_active;

create index if not exists idx_checkins_volunteer
  on public.checkins (volunteer_id);

create unique index if not exists checkins_operation_id_uidx
  on public.checkins (operation_id)
  where operation_id is not null;

create unique index if not exists checkins_deletion_operation_id_uidx
  on public.checkins (deletion_operation_id)
  where deletion_operation_id is not null;

-- Fail explicitly instead of silently preserving duplicate active records.
do $$
begin
  if exists (
    select 1
    from public.checkins
    where is_active
    group by event_id, attendee_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate active check-ins exist for an event/student pair.';
  end if;
end
$$;

create or replace function public.register_attendee(
  p_operation_id uuid,
  p_id text,
  p_full_name text,
  p_email text,
  p_phone text,
  p_organization text,
  p_department_year text,
  p_student_enrollment_number text,
  p_notes text,
  p_created_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_sen text := nullif(lower(btrim(coalesce(p_student_enrollment_number, ''))), '');
  v_email_row public.attendees%rowtype;
  v_sen_row public.attendees%rowtype;
  v_id_row public.attendees%rowtype;
  v_attendee public.attendees%rowtype;
  v_response jsonb;
  v_status text;
begin
  if p_operation_id is null or nullif(btrim(p_id), '') is null
     or nullif(v_email, '') is null then
    raise exception 'Operation ID, attendee ID, and email are required.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('registration-op:' || p_operation_id::text, 0));

  select response into v_response
  from public.registration_operations
  where operation_id = p_operation_id;

  if found then
    if exists (
      select 1 from public.registration_operations
      where operation_id = p_operation_id
        and requested_id = p_id
        and normalized_email = v_email
        and normalized_sen is not distinct from v_sen
    ) then
      if exists (
        select 1
        from public.attendee_deletion_tombstones
        where lower(btrim(attendee_id)) = lower(btrim(p_id))
           or normalized_email = v_email
           or (v_sen is not null and normalized_sen = v_sen)
      ) then
        v_response := jsonb_build_object(
          'status', 'DELETED',
          'message', 'This registration belongs to a deleted attendee and was not restored.'
        );
        update public.registration_operations
        set response = v_response
        where operation_id = p_operation_id;
      end if;
      return v_response;
    end if;
    return jsonb_build_object(
      'status', 'OPERATION_ID_CONFLICT',
      'message', 'This operation ID was already used for different registration details.'
    );
  end if;

  -- Serialize registrations sharing either normalized identity key.
  perform pg_advisory_xact_lock(hashtextextended('email:' || v_email, 0));
  if v_sen is not null then
    perform pg_advisory_xact_lock(hashtextextended('sen:' || v_sen, 0));
  end if;

  if exists (
    select 1
    from public.attendee_deletion_tombstones
    where lower(btrim(attendee_id)) = lower(btrim(p_id))
       or normalized_email = v_email
       or (v_sen is not null and normalized_sen = v_sen)
  ) then
    v_status := 'DELETED';
    v_response := jsonb_build_object(
      'status', v_status,
      'message', 'This queued registration was created before the attendee was deleted and was not restored.'
    );
    insert into public.registration_operations (
      operation_id, requested_id, normalized_email, normalized_sen, response
    ) values (
      p_operation_id, p_id, v_email, v_sen, v_response
    );
    return v_response;
  end if;

  select * into v_email_row
  from public.attendees
  where lower(btrim(email)) = v_email
  limit 1;

  if v_sen is not null then
    select * into v_sen_row
    from public.attendees
    where lower(btrim(student_enrollment_number)) = v_sen
    limit 1;
  end if;

  if v_email_row.id is not null and v_sen_row.id is not null
     and v_email_row.id <> v_sen_row.id then
    v_status := 'IDENTIFIER_CONFLICT';
    v_response := jsonb_build_object(
      'status', v_status,
      'message', 'The email and enrollment number belong to different student records.'
    );
  elsif v_email_row.id is not null then
    if v_sen is not null
       and nullif(btrim(v_email_row.student_enrollment_number), '') is not null
       and lower(btrim(v_email_row.student_enrollment_number)) <> v_sen then
      v_status := 'IDENTIFIER_CONFLICT';
      v_response := jsonb_build_object(
        'status', v_status,
        'message', 'This email is already registered with a different enrollment number.'
      );
    else
      v_status := 'EXISTS';
      v_response := jsonb_build_object(
        'status', v_status,
        'attendee', to_jsonb(v_email_row),
        'message', 'This student is already registered.'
      );
    end if;
  elsif v_sen_row.id is not null then
    v_status := 'EXISTS';
    v_response := jsonb_build_object(
      'status', v_status,
      'attendee', to_jsonb(v_sen_row),
      'message', 'This student is already registered.'
    );
  else
    select * into v_id_row
    from public.attendees
    where lower(btrim(id)) = lower(btrim(p_id));

    if v_id_row.id is not null then
      v_status := 'IDENTIFIER_CONFLICT';
      v_response := jsonb_build_object(
        'status', v_status,
        'message', 'This ticket ID is already assigned to another student.'
      );
    else
      begin
        insert into public.attendees (
          id, full_name, email, phone, organization, department_year,
          student_enrollment_number, notes, created_at
        ) values (
          btrim(p_id), btrim(coalesce(p_full_name, '')), v_email, btrim(coalesce(p_phone, '')),
          btrim(coalesce(p_organization, '')), btrim(coalesce(p_department_year, '')),
          btrim(coalesce(p_student_enrollment_number, '')), btrim(coalesce(p_notes, '')),
          coalesce(p_created_at, now())
        )
        returning * into v_attendee;

        v_status := 'CREATED';
        v_response := jsonb_build_object(
          'status', v_status,
          'attendee', to_jsonb(v_attendee)
        );
      exception when unique_violation then
        select * into v_email_row
        from public.attendees
        where lower(btrim(email)) = v_email
        limit 1;

        if v_sen is not null then
          select * into v_sen_row
          from public.attendees
          where lower(btrim(student_enrollment_number)) = v_sen
          limit 1;
        end if;

        if v_email_row.id is not null and v_sen_row.id is not null
           and v_email_row.id <> v_sen_row.id then
          v_status := 'IDENTIFIER_CONFLICT';
          v_response := jsonb_build_object(
            'status', v_status,
            'message', 'The email and enrollment number belong to different student records.'
          );
        elsif v_email_row.id is not null or v_sen_row.id is not null then
          v_attendee := case when v_email_row.id is not null then v_email_row else v_sen_row end;
          v_status := 'EXISTS';
          v_response := jsonb_build_object(
            'status', v_status,
            'attendee', to_jsonb(v_attendee),
            'message', 'This student is already registered.'
          );
        else
          v_status := 'IDENTIFIER_CONFLICT';
          v_response := jsonb_build_object(
            'status', v_status,
            'message', 'The generated ticket ID is already in use.'
          );
        end if;
      end;
    end if;
  end if;

  insert into public.registration_operations (
    operation_id, requested_id, normalized_email, normalized_sen, response
  ) values (
    p_operation_id, p_id, v_email, v_sen, v_response
  );
  return v_response;
end
$$;

create or replace function public.record_checkin(
  p_operation_id uuid,
  p_event_id text,
  p_attendee_id text,
  p_attendee_name text,
  p_volunteer_id text,
  p_station text,
  p_scanned_at timestamptz,
  p_expected_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_previous public.checkin_operations%rowtype;
  v_state public.checkins%rowtype;
  v_revision bigint := 0;
  v_response jsonb;
  v_status text;
begin
  if p_operation_id is null or nullif(btrim(p_event_id), '') is null
     or nullif(btrim(p_attendee_id), '') is null
     or p_expected_revision is null then
    raise exception 'Operation ID, event ID, attendee ID, and expected revision are required.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('checkin-op:' || p_operation_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended(btrim(p_event_id) || ':' || btrim(p_attendee_id), 0));

  select * into v_previous
  from public.checkin_operations
  where operation_id = p_operation_id;

  if found then
    if v_previous.event_id = btrim(p_event_id)
       and v_previous.attendee_id = btrim(p_attendee_id)
       and v_previous.operation_type = 'CHECK_IN'
       and v_previous.expected_revision = p_expected_revision then
      select * into v_state
      from public.checkins
      where event_id = btrim(p_event_id)
        and attendee_id = btrim(p_attendee_id);

      if v_state.attendee_id is null then
        if exists (select 1 from public.attendees where id = btrim(p_attendee_id)) then
          return jsonb_build_object('status', 'STALE', 'revision', 0, 'checkin', null);
        end if;
        return jsonb_build_object('status', 'NOT_FOUND', 'revision', 0, 'checkin', null);
      elsif not v_state.is_active then
        return jsonb_build_object(
          'status', 'STALE',
          'revision', v_state.revision,
          'checkin', to_jsonb(v_state)
        );
      elsif v_state.operation_id = p_operation_id then
        return v_previous.response;
      end if;
      return jsonb_build_object(
        'status', 'DUPLICATE',
        'revision', v_state.revision,
        'checkin', to_jsonb(v_state)
      );
    end if;
    return jsonb_build_object('status', 'OPERATION_ID_CONFLICT');
  end if;

  select * into v_state
  from public.checkins
  where event_id = btrim(p_event_id)
    and attendee_id = btrim(p_attendee_id)
  for update;

  if v_state.attendee_id is not null then
    v_revision := v_state.revision;
  end if;

  if not exists (select 1 from public.attendees where id = btrim(p_attendee_id)) then
    v_status := 'NOT_FOUND';
  elsif v_state.is_active then
    v_status := 'DUPLICATE';
  elsif v_revision <> p_expected_revision then
    v_status := 'STALE';
  else
    insert into public.checkins (
      event_id, attendee_id, attendee_name, volunteer_id, station,
      scanned_at, synced_at, is_active, revision, operation_id,
      deletion_operation_id, deleted_at
    ) values (
      btrim(p_event_id), btrim(p_attendee_id), btrim(coalesce(p_attendee_name, '')),
      coalesce(nullif(btrim(p_volunteer_id), ''), 'unknown'), coalesce(nullif(btrim(p_station), ''), 'Main Gate'),
      coalesce(p_scanned_at, now()), now(), true, v_revision,
      p_operation_id, null, null
    )
    on conflict (event_id, attendee_id) do update set
      attendee_name = excluded.attendee_name,
      volunteer_id = excluded.volunteer_id,
      station = excluded.station,
      scanned_at = excluded.scanned_at,
      synced_at = now(),
      is_active = true,
      revision = excluded.revision,
      operation_id = excluded.operation_id,
      deletion_operation_id = null,
      deleted_at = null
    returning * into v_state;
    v_status := 'ACCEPTED';
  end if;

  v_revision := coalesce(v_state.revision, v_revision);
  v_response := jsonb_build_object(
    'status', v_status,
    'revision', v_revision,
    'checkin', case when v_state.attendee_id is null then null else to_jsonb(v_state) end
  );

  insert into public.checkin_operations (
    operation_id, event_id, attendee_id, operation_type, expected_revision, response
  ) values (
    p_operation_id, btrim(p_event_id), btrim(p_attendee_id),
    'CHECK_IN', p_expected_revision, v_response
  );
  return v_response;
end
$$;

create or replace function public.delete_checkin(
  p_operation_id uuid,
  p_event_id text,
  p_attendee_id text,
  p_expected_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_previous public.checkin_operations%rowtype;
  v_state public.checkins%rowtype;
  v_attendee public.attendees%rowtype;
  v_revision bigint := 0;
  v_response jsonb;
  v_status text;
begin
  if p_operation_id is null or nullif(btrim(p_event_id), '') is null
     or nullif(btrim(p_attendee_id), '') is null
     or p_expected_revision is null then
    raise exception 'Operation ID, event ID, attendee ID, and expected revision are required.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('checkin-op:' || p_operation_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended(btrim(p_event_id) || ':' || btrim(p_attendee_id), 0));

  select * into v_previous
  from public.checkin_operations
  where operation_id = p_operation_id;

  if found then
    if v_previous.event_id = btrim(p_event_id)
       and v_previous.attendee_id = btrim(p_attendee_id)
       and v_previous.operation_type = 'DELETE'
       and v_previous.expected_revision = p_expected_revision then
      select * into v_state
      from public.checkins
      where event_id = btrim(p_event_id)
        and attendee_id = btrim(p_attendee_id);

      if v_state.attendee_id is null then
        return jsonb_build_object(
          'status', 'NOT_FOUND',
          'revision', p_expected_revision,
          'checkin', null
        );
      elsif v_state.is_active then
        return jsonb_build_object(
          'status', 'STALE',
          'revision', v_state.revision,
          'checkin', to_jsonb(v_state)
        );
      end if;
      return jsonb_build_object(
        'status', 'ALREADY_DELETED',
        'revision', v_state.revision,
        'checkin', to_jsonb(v_state)
      );
    end if;
    return jsonb_build_object('status', 'OPERATION_ID_CONFLICT');
  end if;

  select * into v_state
  from public.checkins
  where event_id = btrim(p_event_id)
    and attendee_id = btrim(p_attendee_id)
  for update;

  if v_state.attendee_id is not null then
    v_revision := v_state.revision;
  end if;

  if not exists (select 1 from public.attendees where id = btrim(p_attendee_id)) then
    v_status := 'NOT_FOUND';
  elsif v_revision <> p_expected_revision then
    v_status := 'STALE';
  elsif v_state.attendee_id is not null and not v_state.is_active then
    v_status := 'ALREADY_DELETED';
  else
    select * into v_attendee
    from public.attendees
    where id = btrim(p_attendee_id);

    if v_state.attendee_id is not null then
      update public.checkins
      set is_active = false,
          revision = v_revision + 1,
          deletion_operation_id = p_operation_id,
          deleted_at = now(),
          synced_at = now()
      where event_id = btrim(p_event_id)
        and attendee_id = btrim(p_attendee_id)
      returning * into v_state;
    else
      insert into public.checkins (
        event_id, attendee_id, attendee_name, volunteer_id, station,
        scanned_at, synced_at, is_active, revision, deletion_operation_id, deleted_at
      ) values (
        btrim(p_event_id), btrim(p_attendee_id), v_attendee.full_name, '',
        'Main Gate', now(), now(), false, 1, p_operation_id, now()
      )
      returning * into v_state;
    end if;
    v_revision := v_state.revision;
    v_status := 'DELETED';
  end if;

  v_response := jsonb_build_object(
    'status', v_status,
    'revision', v_revision,
    'checkin', case when v_state.attendee_id is null then null else to_jsonb(v_state) end
  );

  insert into public.checkin_operations (
    operation_id, event_id, attendee_id, operation_type, expected_revision, response
  ) values (
    p_operation_id, btrim(p_event_id), btrim(p_attendee_id),
    'DELETE', p_expected_revision, v_response
  );
  return v_response;
end
$$;

drop function if exists public.delete_attendee(uuid, text);

create or replace function public.delete_attendee(
  p_operation_id uuid,
  p_attendee_id text,
  p_email text,
  p_student_enrollment_number text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_previous public.attendee_deletion_operations%rowtype;
  v_attendee public.attendees%rowtype;
  v_deleted_id text;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_sen text := nullif(lower(btrim(coalesce(p_student_enrollment_number, ''))), '');
  v_response jsonb;
begin
  if p_operation_id is null or nullif(btrim(p_attendee_id), '') is null then
    raise exception 'Operation ID and attendee ID are required.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('attendee-delete-op:' || p_operation_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('attendee:' || btrim(p_attendee_id), 0));

  select * into v_previous
  from public.attendee_deletion_operations
  where operation_id = p_operation_id;

  if found then
    if v_previous.attendee_id = btrim(p_attendee_id) then
      return v_previous.response;
    end if;
    return jsonb_build_object('status', 'OPERATION_ID_CONFLICT');
  end if;

  select * into v_attendee
  from public.attendees
  where id = btrim(p_attendee_id)
  for update;

  if v_attendee.id is not null then
    v_email := lower(btrim(v_attendee.email));
    v_sen := nullif(lower(btrim(v_attendee.student_enrollment_number)), '');
    if v_email <> '' then
      perform pg_advisory_xact_lock(hashtextextended('email:' || v_email, 0));
    end if;
    if v_sen is not null then
      perform pg_advisory_xact_lock(
        hashtextextended('sen:' || v_sen, 0)
      );
    end if;
  else
    if v_email <> '' then
      perform pg_advisory_xact_lock(hashtextextended('email:' || v_email, 0));
    end if;
    if v_sen is not null then
      perform pg_advisory_xact_lock(hashtextextended('sen:' || v_sen, 0));
    end if;
  end if;

  insert into public.attendee_deletion_tombstones as tombstone (
    attendee_id, normalized_email, normalized_sen, deleted_at
  ) values (
    btrim(p_attendee_id),
    nullif(v_email, ''),
    v_sen,
    now()
  )
  on conflict (attendee_id) do update
    set normalized_email = coalesce(excluded.normalized_email, tombstone.normalized_email),
        normalized_sen = coalesce(excluded.normalized_sen, tombstone.normalized_sen),
        deleted_at = excluded.deleted_at;

  if v_attendee.id is not null then
    delete from public.attendees
    where id = v_attendee.id
    returning id into v_deleted_id;
  end if;

  v_response := jsonb_build_object(
    'status', case when v_deleted_id is null then 'NOT_FOUND' else 'DELETED' end,
    'attendee_id', btrim(p_attendee_id)
  );
  insert into public.attendee_deletion_operations (operation_id, attendee_id, response)
  values (p_operation_id, btrim(p_attendee_id), v_response);
  return v_response;
end
$$;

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
left join public.checkins c
  on c.attendee_id = a.id
  and c.is_active
  and c.event_id = 'tedx-club-december-2026'
order by a.created_at desc;

alter table public.attendees enable row level security;
alter table public.checkins enable row level security;
alter table public.registration_operations enable row level security;
alter table public.checkin_operations enable row level security;
alter table public.attendee_deletion_operations enable row level security;
alter table public.attendee_deletion_tombstones enable row level security;

drop policy if exists "Allow anon read attendees" on public.attendees;
drop policy if exists "Allow anon register attendees" on public.attendees;
drop policy if exists "Allow anon delete attendees" on public.attendees;
drop policy if exists "Allow anon read checkins" on public.checkins;
drop policy if exists "Allow anon insert checkins" on public.checkins;
drop policy if exists "Allow anon delete checkins" on public.checkins;

create policy "Allow anon read attendees"
  on public.attendees for select
  to anon, authenticated
  using (true);

create policy "Allow anon read checkins"
  on public.checkins for select
  to anon, authenticated
  using (true);

revoke all on public.registration_operations from public, anon, authenticated;
revoke all on public.checkin_operations from public, anon, authenticated;
revoke all on public.attendee_deletion_operations from public, anon, authenticated;
revoke all on public.attendee_deletion_tombstones from public, anon, authenticated;
revoke all on function public.register_attendee(uuid, text, text, text, text, text, text, text, text, timestamptz) from public;
revoke all on function public.record_checkin(uuid, text, text, text, text, text, timestamptz, bigint) from public;
revoke all on function public.delete_checkin(uuid, text, text, bigint) from public;
revoke all on function public.delete_attendee(uuid, text, text, text) from public;
grant execute on function public.register_attendee(uuid, text, text, text, text, text, text, text, text, timestamptz) to anon, authenticated;
grant execute on function public.record_checkin(uuid, text, text, text, text, text, timestamptz, bigint) to anon, authenticated;
grant execute on function public.delete_checkin(uuid, text, text, bigint) to anon, authenticated;
grant execute on function public.delete_attendee(uuid, text, text, text) to anon, authenticated;
