begin;
set local lock_timeout = '4s';

-- Only touch new request types and the two existing schedule-kind checks.
alter table public.requests add column if not exists punch_event text;
alter table public.requests drop constraint if exists requests_request_type_check;
alter table public.requests add constraint requests_request_type_check check (
  request_type in ('missed_punch', 'leave', 'gps_issue', 'cross_store', 'other',
    'sick_leave', 'absence', 'annual_leave', 'day_off')
);
alter table public.requests drop constraint if exists requests_punch_event_check;
alter table public.requests add constraint requests_punch_event_check check (
  punch_event is null or (
    request_type = 'missed_punch' and related_time is not null
    and punch_event in ('clock_in', 'break_start', 'break_end', 'clock_out')
  )
);
create unique index if not exists requests_one_pending_schedule_request
  on public.requests (employee_id, request_date) where status = 'pending'
  and request_type in ('sick_leave', 'absence', 'annual_leave', 'day_off');
create unique index if not exists requests_one_pending_punch_event
  on public.requests (employee_id, request_date, punch_event)
  where status = 'pending' and request_type = 'missed_punch' and punch_event is not null;

alter table public.schedules add column if not exists approved_request_id uuid
  references public.requests(id);
alter table public.schedules drop constraint if exists schedules_kind_consistency_check;
alter table public.schedules drop constraint if exists hola_schedule_kind_consistency_v1;
alter table public.schedules add constraint hola_schedule_kind_consistency_v1 check (
  (schedule_kind = 'work' and not is_day_off and starts_at is not null and ends_at is not null and ends_at > starts_at)
  or (schedule_kind in ('day_off', 'annual_leave', 'sick_leave', 'absence')
    and is_day_off and starts_at is null and ends_at is null)
);

-- Keep the existing per-user annual leave limit, even across legacy clients
-- and concurrent reviews. The shared lock also serializes roster edits and
-- non-work-day approvals for the relevant employee and calendar year.
create or replace function public.hola_schedule_year_guard_v1()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_year integer := extract(year from new.work_date);
begin
  perform pg_advisory_xact_lock(hashtextextended('hola:roster:' || new.employee_id || ':' || v_year, 0));
  if new.schedule_kind = 'annual_leave' and new.published and (
    select count(*) from public.schedules s
    where s.employee_id = new.employee_id and s.schedule_kind = 'annual_leave' and s.published
      and s.work_date between make_date(v_year, 1, 1) and make_date(v_year, 12, 31)
      and s.work_date <> new.work_date
  ) >= 30 then
    raise exception 'ANNUAL_LEAVE_LIMIT_REACHED' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke all on function public.hola_schedule_year_guard_v1() from public, anon, authenticated;
drop trigger if exists hola_schedule_year_guard_v1 on public.schedules;
create trigger hola_schedule_year_guard_v1 before insert or update on public.schedules
  for each row execute function public.hola_schedule_year_guard_v1();

-- Both template modes use the same write guard and preserve approved exceptions.
create or replace function public.hola_apply_month_roster_v1(
  p_actor uuid, p_employee uuid, p_month date, p_rows jsonb, p_preview boolean, p_require_full_month boolean
)
returns jsonb
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_end date := (p_month + interval '1 month')::date;
  v_year integer := extract(year from p_month);
  v_days integer := v_end - p_month;
  v_preserved integer;
  v_generated integer;
begin
  if not exists (select 1 from public.profiles where user_id = p_actor and role = 'manager' and active) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where user_id = p_employee and role = 'employee' and active) then
    raise exception 'EMPLOYEE_NOT_ACTIVE' using errcode = 'P0001';
  end if;
  if p_month is null or extract(day from p_month) <> 1 or p_month < date '2026-09-01'
    or p_preview is null or p_require_full_month is null or jsonb_typeof(p_rows) is distinct from 'array'
    or (p_require_full_month and jsonb_array_length(p_rows) <> v_days)
    or jsonb_array_length(p_rows) > v_days
    or (select count(distinct x.work_date) from jsonb_to_recordset(p_rows) as x(work_date date)) <> jsonb_array_length(p_rows)
    or exists (
      select 1 from jsonb_to_recordset(p_rows) as x(work_date date, schedule_kind text, store_id uuid)
      where x.work_date is null or x.work_date < p_month or x.work_date >= v_end
        or x.schedule_kind is null or x.schedule_kind not in ('work', 'day_off') or x.store_id is null
    ) then raise exception 'INVALID_WEEK_PATTERN' using errcode = '22023'; end if;
  if not p_preview then
    perform pg_advisory_xact_lock(hashtextextended('hola:roster:' || p_employee || ':' || v_year, 0));
  end if;
  select count(*) into v_preserved from public.schedules s
  where s.employee_id = p_employee and s.work_date >= p_month and s.work_date < v_end
    and (s.approved_request_id is not null or (s.published and s.schedule_kind in ('annual_leave', 'sick_leave', 'absence')));
  if p_preview then
    select count(*) into v_generated from jsonb_to_recordset(p_rows) as x(work_date date)
    where not exists (
      select 1 from public.schedules s where s.employee_id = p_employee and s.work_date = x.work_date
        and (s.approved_request_id is not null or (s.published and s.schedule_kind in ('annual_leave', 'sick_leave', 'absence')))
    );
    return jsonb_build_object('count', v_days, 'generated', v_generated, 'preserved', v_preserved,
      'unmatched', v_days - v_generated - v_preserved);
  end if;
  insert into public.schedules (employee_id, store_id, work_date, starts_at, ends_at, break_minutes,
    is_day_off, schedule_kind, published, notes, created_by)
  select p_employee, x.store_id, x.work_date, x.starts_at, x.ends_at, x.break_minutes,
    x.is_day_off, x.schedule_kind, true, x.notes, p_actor
  from jsonb_to_recordset(p_rows) as x(store_id uuid, work_date date, starts_at timestamptz, ends_at timestamptz,
    break_minutes integer, is_day_off boolean, schedule_kind text, notes text)
  on conflict (employee_id, work_date) do update set
    store_id = excluded.store_id, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
    break_minutes = excluded.break_minutes, is_day_off = excluded.is_day_off, schedule_kind = excluded.schedule_kind,
    published = true, notes = case when p_require_full_month then excluded.notes else public.schedules.notes end,
    created_by = excluded.created_by
  where public.schedules.approved_request_id is null
    and not (public.schedules.published and public.schedules.schedule_kind in ('annual_leave', 'sick_leave', 'absence'));
  get diagnostics v_generated = row_count;
  return jsonb_build_object('count', v_days, 'generated', v_generated, 'preserved', v_preserved,
    'unmatched', v_days - v_generated - v_preserved);
end;
$$;
revoke all on function public.hola_apply_month_roster_v1(uuid, uuid, date, jsonb, boolean, boolean) from public, anon, authenticated;
grant execute on function public.hola_apply_month_roster_v1(uuid, uuid, date, jsonb, boolean, boolean) to service_role;

create or replace function public.hola_publish_weekly_roster_v1(p_actor uuid, p_employee uuid, p_month date, p_rows jsonb)
returns jsonb language sql set search_path = pg_catalog, public, pg_temp as $$
  select public.hola_apply_month_roster_v1(p_actor, p_employee, p_month, p_rows, false, true);
$$;
revoke all on function public.hola_publish_weekly_roster_v1(uuid, uuid, date, jsonb) from public, anon, authenticated;
grant execute on function public.hola_publish_weekly_roster_v1(uuid, uuid, date, jsonb) to service_role;

-- Copy the same weekday and occurrence (first Monday, second Monday, etc.).
-- For a missing occurrence use the nearest regular shift on that weekday.
create or replace function public.hola_copy_previous_roster_v1(p_actor uuid, p_employee uuid, p_month date, p_preview boolean)
returns jsonb language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  v_prior date := (p_month - interval '1 month')::date;
  v_last date := (p_month + interval '1 month' - interval '1 day')::date;
  v_prior_year integer := extract(year from v_prior);
  v_target_year integer := extract(year from p_month);
  v_rows jsonb;
begin
  if not exists (select 1 from public.profiles where user_id = p_actor and role = 'manager' and active) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where user_id = p_employee and role = 'employee' and active) then
    raise exception 'EMPLOYEE_NOT_ACTIVE' using errcode = 'P0001';
  end if;
  if p_preview is null or p_month is null or extract(day from p_month) <> 1 or p_month < date '2026-09-01' then
    raise exception 'INVALID_MONTH' using errcode = '22023';
  end if;
  if not p_preview then
    perform pg_advisory_xact_lock(hashtextextended('hola:roster:' || p_employee || ':' || v_prior_year, 0));
    if v_target_year <> v_prior_year then
      perform pg_advisory_xact_lock(hashtextextended('hola:roster:' || p_employee || ':' || v_target_year, 0));
    end if;
  end if;
  with source_days as (
    select s.work_date, s.store_id, s.schedule_kind, s.is_day_off, s.break_minutes,
      extract(isodow from s.work_date) as weekday, (extract(day from s.work_date)::int - 1) / 7 as week_ordinal,
      (s.starts_at at time zone 'Europe/Madrid')::time as start_time, (s.ends_at at time zone 'Europe/Madrid')::time as end_time
    from public.schedules s join public.stores st on st.id = s.store_id and st.active
    where s.employee_id = p_employee and s.work_date >= v_prior and s.work_date < p_month
      and s.published and s.approved_request_id is null and s.schedule_kind in ('work', 'day_off')
      and (s.is_day_off or (
        (s.starts_at at time zone 'Europe/Madrid')::date = s.work_date and (s.ends_at at time zone 'Europe/Madrid')::date = s.work_date
        and (s.starts_at at time zone 'Europe/Madrid') < (s.ends_at at time zone 'Europe/Madrid')))
  ), target_days as (
    select p_month + offset_days as work_date from generate_series(0, v_last - p_month) g(offset_days)
  ), matches as (
    select d.work_date, t.store_id, t.schedule_kind, t.is_day_off, t.break_minutes,
      d.work_date + t.start_time as local_start, d.work_date + t.end_time as local_end
    from target_days d cross join lateral (
      select s.* from source_days s where s.weekday = extract(isodow from d.work_date)
      order by abs(s.week_ordinal - (extract(day from d.work_date)::int - 1) / 7), s.work_date desc limit 1
    ) t
  ), roster as (
    select work_date, store_id, schedule_kind, is_day_off, break_minutes,
      local_start at time zone 'Europe/Madrid' as starts_at,
      local_end at time zone 'Europe/Madrid' as ends_at
    from matches
    where is_day_off or (
      local_start at time zone 'Europe/Madrid' at time zone 'Europe/Madrid' = local_start
      and local_end at time zone 'Europe/Madrid' at time zone 'Europe/Madrid' = local_end
      and local_start at time zone 'Europe/Madrid' < local_end at time zone 'Europe/Madrid')
  )
  select jsonb_agg(to_jsonb(roster) order by work_date) into v_rows from roster;
  if v_rows is null then raise exception 'NO_PREVIOUS_ROSTER' using errcode = 'P0001'; end if;
  return public.hola_apply_month_roster_v1(p_actor, p_employee, p_month, v_rows, p_preview, false)
    || jsonb_build_object('source_month', to_char(v_prior, 'YYYY-MM'));
end;
$$;
revoke all on function public.hola_copy_previous_roster_v1(uuid, uuid, date, boolean) from public, anon, authenticated;
grant execute on function public.hola_copy_previous_roster_v1(uuid, uuid, date, boolean) to service_role;

-- Use effective (audited) punch order, not an invented raw event. Old kiosk
-- and GPS clients still use the same event shape at the API boundary.
create or replace function public.hola_check_live_punch_v1()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_day date := (new.occurred_at at time zone 'Europe/Madrid')::date;
  v_schedule public.schedules%rowtype;
  v_times public.attendance_daily%rowtype;
  v_event text := new.event_type::text;
  v_last timestamptz;
begin
  if new.source::text not in ('kiosk', 'gps') then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('hola:roster:' || new.employee_id || ':' || extract(year from v_day)::integer, 0));
  perform pg_advisory_xact_lock(hashtextextended(new.employee_id::text || ':' || v_day::text, 0));
  select * into v_schedule from public.schedules where employee_id = new.employee_id and work_date = v_day;
  if v_schedule.is_day_off and (new.gps_permission_id is null or v_schedule.schedule_kind in ('sick_leave', 'absence')) then
    raise exception 'SCHEDULE_DAY_OFF' using errcode = 'P0001';
  end if;
  select * into v_times from public.attendance_daily where employee_id = new.employee_id and work_date = v_day;
  if v_times.correction_kind = 'absence'
    or (v_times.clock_in is null and (v_event <> 'clock_in' or v_times.break_start is not null or v_times.break_end is not null))
    or (v_times.clock_in is not null and v_event = 'clock_in')
    or v_times.clock_out is not null
    or (v_event = 'break_start' and (v_times.break_start is not null or v_times.break_end is not null))
    or (v_event = 'break_end' and (v_times.break_start is null or v_times.break_end is not null))
    or (v_event = 'clock_out' and v_times.break_start is not null and v_times.break_end is null) then
    raise exception 'INVALID_EVENT_SEQUENCE' using errcode = 'P0001';
  end if;
  v_last := greatest(v_times.clock_in, v_times.break_start, v_times.break_end, v_times.clock_out);
  if v_last is not null and new.occurred_at <= v_last then
    raise exception 'INVALID_EVENT_SEQUENCE' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke all on function public.hola_check_live_punch_v1() from public, anon, authenticated;
drop trigger if exists hola_check_live_punch_v1 on public.attendance_events;
create trigger hola_check_live_punch_v1 before insert on public.attendance_events
  for each row execute function public.hola_check_live_punch_v1();

-- Every approval path (including older frontends) goes through this trigger.
-- Status, schedule/current attendance and audit history commit or roll back
-- together. Employees still have INSERT and SELECT only on their own requests.
create or replace function public.hola_apply_request_review_v1()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_day date := old.request_date;
  v_year integer := extract(year from old.request_date);
  v_today date := (statement_timestamp() at time zone 'Europe/Madrid')::date;
  v_employee uuid := old.employee_id;
  v_actor uuid := new.reviewed_by;
  v_before public.schedules%rowtype;
  v_after public.schedules%rowtype;
  v_store uuid;
  v_daily public.attendance_daily%rowtype;
  v_punch text := old.punch_event;
  v_local timestamp;
  v_time timestamptz;
  v_candidate timestamptz;
  v_fields timestamptz[];
  v_previous timestamptz;
  v_slot integer;
  v_correction jsonb;
begin
  if old.status <> 'pending' or new.status = old.status
    or old.request_type not in ('missed_punch', 'sick_leave', 'absence', 'annual_leave', 'day_off') then
    return new;
  end if;
  if not exists (select 1 from public.profiles p where p.user_id = v_actor and p.role = 'manager' and p.active) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if new.status <> 'approved' then return new; end if;

  if not exists (select 1 from public.profiles p where p.user_id = v_employee and p.role = 'employee') then
    raise exception 'EMPLOYEE_NOT_FOUND' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('hola:roster:' || v_employee || ':' || v_year, 0));
  -- Same day lock as the existing append-only attendance correction RPC.
  perform pg_advisory_xact_lock(hashtextextended(v_employee::text || ':' || v_day::text, 0));
  select * into v_before from public.schedules where employee_id = v_employee and work_date = v_day;
  select * into v_daily from public.attendance_daily where employee_id = v_employee and work_date = v_day;

  if old.request_type = 'missed_punch' then
    if v_punch is null then
      v_punch := case
        when starts_with(old.reason, '[上班 / Entrada]') then 'clock_in'
        when starts_with(old.reason, '[开始休息 / Inicio pausa]') then 'break_start'
        when starts_with(old.reason, '[结束休息 / Fin pausa]') then 'break_end'
        when starts_with(old.reason, '[下班 / Salida]') then 'clock_out'
      end;
    end if;
    v_slot := array_position(array['clock_in','break_start','break_end','clock_out'], v_punch);
    if old.related_time is null or v_slot is null then
      -- Some original requests were submitted without a punch type or time.
      -- They retain the existing explicit manual-correction workflow.
      return new;
    end if;
    if v_day > v_today then raise exception 'INVALID_WORKDATE' using errcode = 'P0001'; end if;
    if v_before.is_day_off or v_daily.correction_kind = 'absence' then
      raise exception 'REQUEST_NON_WORK_DAY' using errcode = 'P0001';
    end if;
    v_local := v_day + old.related_time;
    v_time := v_local at time zone 'Europe/Madrid';
    if (v_time at time zone 'Europe/Madrid') <> v_local or v_local::date <> v_day then
      raise exception 'INVALID_LOCAL_TIME' using errcode = 'P0001';
    end if;
    if v_time > clock_timestamp() then raise exception 'REQUEST_TIME_IN_FUTURE' using errcode = 'P0001'; end if;
    v_fields := array[v_daily.clock_in, v_daily.break_start, v_daily.break_end, v_daily.clock_out];
    if v_fields[v_slot] is not null then
      if date_trunc('minute', v_fields[v_slot]) = date_trunc('minute', v_time) then
        insert into public.audit_logs (actor_id, action, target_type, target_id, details)
        values (v_actor, 'approve_existing_punch', 'request', old.id::text,
          jsonb_build_object('employee_id', v_employee, 'work_date', v_day, 'punch_event', v_punch));
        return new;
      end if;
      raise exception 'REQUEST_PUNCH_ALREADY_EXISTS' using errcode = 'P0001';
    end if;
    v_fields[v_slot] := v_time;
    foreach v_candidate in array v_fields loop
      if v_candidate is not null then
        if v_previous is not null and v_candidate <= v_previous then
          raise exception 'INVALID_TIME_RANGE' using errcode = 'P0001';
        end if;
        v_previous := v_candidate;
      end if;
    end loop;
    v_correction := public.hola_save_attendance_correction_v1(v_actor, jsonb_build_object(
      'employee_id', v_employee, 'work_date', v_day, 'correction_kind', 'attendance',
      'corrected_clock_in', v_fields[1], 'corrected_break_start', v_fields[2],
      'corrected_break_end', v_fields[3], 'corrected_clock_out', v_fields[4],
      'reason', '补卡申请已批准 / Solicitud de fichaje aprobada (' || old.id || ')'
    ));
    insert into public.audit_logs (actor_id, action, target_type, target_id, details)
    values (v_actor, 'approve_and_correct_punch', 'request', old.id::text,
      jsonb_build_object('employee_id', v_employee, 'work_date', v_day,
        'punch_event', v_punch, 'correction_id', v_correction->>'id'));
    return new;
  end if;

  if v_day < date '2026-09-01' or (old.request_type = 'absence' and v_day > v_today) then
    raise exception 'INVALID_WORKDATE' using errcode = 'P0001';
  end if;
  -- Never classify a performed shift as a full day off or erase its hours.
  if coalesce(v_daily.actual_event_count, 0) > 0
    or v_daily.clock_in is not null or v_daily.clock_out is not null
    or v_daily.break_start is not null or v_daily.break_end is not null then
    raise exception 'REQUEST_DAY_HAS_PUNCHES' using errcode = 'P0001';
  end if;
  v_store := v_before.store_id;
  if v_store is null then
    select p.home_store_id into v_store from public.profiles p
      join public.stores s on s.id = p.home_store_id and s.active
      where p.user_id = v_employee;
  end if;
  if v_store is null then raise exception 'REQUEST_STORE_REQUIRED' using errcode = 'P0001'; end if;
  insert into public.schedules (
    employee_id, store_id, work_date, starts_at, ends_at, break_minutes,
    is_day_off, schedule_kind, published, created_by, approved_request_id
  ) values (v_employee, v_store, v_day, null, null, 0, true, old.request_type, true, v_actor, old.id)
  on conflict (employee_id, work_date) do update set
    starts_at = null, ends_at = null, is_day_off = true,
    schedule_kind = excluded.schedule_kind, published = true, approved_request_id = excluded.approved_request_id
  returning * into v_after;
  -- Free-text request reasons remain on the access-controlled request only.
  insert into public.audit_logs (actor_id, action, target_type, target_id, details)
  values (v_actor, 'approve_and_update_schedule', 'request', old.id::text,
    jsonb_build_object('employee_id', v_employee, 'work_date', v_day, 'schedule_id', v_after.id,
      'before', case when v_before.id is null then null else jsonb_build_object(
        'schedule_kind', v_before.schedule_kind, 'starts_at', v_before.starts_at, 'ends_at', v_before.ends_at) end,
      'schedule_kind', v_after.schedule_kind));
  return new;
end;
$$;
revoke all on function public.hola_apply_request_review_v1() from public, anon, authenticated;
drop trigger if exists hola_apply_request_review_v1 on public.requests;
create trigger hola_apply_request_review_v1 before update of status on public.requests
  for each row execute function public.hola_apply_request_review_v1();

notify pgrst, 'reload schema';
commit;
