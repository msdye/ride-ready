-- Ride Ready: parts-based bikes (run after 01 and 02)
-- Each bike is built from parts; each part gets its own service schedules from the catalog.
-- Replaces the Phase 1 "components" list. Test data in it is removed.

drop function if exists public.component_status();
drop function if exists public.log_service(uuid, timestamptz, numeric, numeric, text);
drop table if exists public.service_log;
drop table if exists public.components;
drop table if exists public.catalog;

-- ---------------------------------------------------------------
-- Reference data (read-only to riders)
-- ---------------------------------------------------------------
create table public.part_types (
  key          text primary key,
  label        text not null,
  grp          text not null,      -- Suspension, Drivetrain, Brakes, Wheels, Frame, E-bike
  category     text not null,      -- which wear multipliers apply (see wear_factors)
  template_key text not null,      -- which service schedules apply (see task_templates)
  sort         int not null
);

insert into public.part_types (key, label, grp, category, template_key, sort) values
  ('fork','Fork','Suspension','Fork','fork',10),
  ('shock','Rear shock','Suspension','Shock','shock',11),
  ('dropper','Dropper post','Suspension','Dropper','dropper',12),
  ('chain','Chain','Drivetrain','Drivetrain','chain',20),
  ('cassette','Cassette & chainring','Drivetrain','Drivetrain','cassette',21),
  ('rear_derailleur','Rear derailleur & shifting','Drivetrain','Drivetrain','shifting',22),
  ('hanger','Derailleur hanger','Drivetrain','Drivetrain','hanger',23),
  ('brake_front','Front brake','Brakes','Brakes','brake',30),
  ('brake_rear','Rear brake','Brakes','Brakes','brake',31),
  ('pads_front','Front brake pads','Brakes','Brakes','pads',32),
  ('pads_rear','Rear brake pads','Brakes','Brakes','pads',33),
  ('rotor_front','Front rotor','Brakes','Brakes','rotor',34),
  ('rotor_rear','Rear rotor','Brakes','Brakes','rotor',35),
  ('tire_front','Front tire','Wheels','Wheels','tire_front',40),
  ('tire_rear','Rear tire','Wheels','Wheels','tire_rear',41),
  ('sealant_front','Front sealant','Wheels','Wheels','sealant',42),
  ('sealant_rear','Rear sealant','Wheels','Wheels','sealant',43),
  ('wheel_front','Front wheel & hub','Wheels','Wheels','wheel',44),
  ('wheel_rear','Rear wheel & hub','Wheels','Wheels','wheel',45),
  ('pivots','Frame pivot bearings','Frame','Frame','pivots',50),
  ('bottom_bracket','Bottom bracket','Frame','Frame','bottom_bracket',51),
  ('headset','Headset','Frame','Frame','headset',52),
  ('bar_tape','Bar tape','Frame','Frame','bar_tape',53),
  ('motor','Motor & battery','E-bike','E-bike','motor',60);

-- Starting kits: which parts a new bike gets
create table public.kits (
  kit       text not null,
  part_type text not null references public.part_types,
  primary key (kit, part_type)
);
insert into public.kits (kit, part_type)
select k.kit, p.key from public.part_types p
cross join (values ('full_suspension'), ('hardtail'), ('road'), ('gravel')) k(kit)
where p.key <> 'motor'
  and not (k.kit = 'hardtail' and p.key in ('shock','pivots','bar_tape'))
  and not (k.kit = 'full_suspension' and p.key = 'bar_tape')
  and not (k.kit in ('road','gravel') and p.key in ('fork','shock','dropper','pivots'));

-- Service schedules. Brand-specific rows win over 'Any other' rows; 'Any' rows always apply.
-- model_match: a pattern tested against the part's model. Rows with a pattern apply when it matches;
-- if none of a brand's patterned rows match, the ones marked is_default apply.
create table public.task_templates (
  id           serial primary key,
  template_key text not null,
  brand        text not null,
  task         text not null,
  every_hrs    numeric,
  every_mi     numeric,
  every_months numeric,
  basis        text not null check (basis in ('Manufacturer','Reported','Shop default')),
  applies_to   text,
  note         text,
  source_url   text,
  model_match  text,
  is_default   boolean not null default false,
  bike_kinds   text[],             -- null: any kind of bike
  ebike        boolean,            -- null: either; true: e-bikes only; false: not e-bikes
  on_crash     boolean not null default false
);

-- Production bikes (empty for now: fill from a spec database or MJ's best sellers)
create table public.bike_models (
  id        serial primary key,
  brand     text not null,
  model     text not null,
  year      int,
  build     text,
  kit       text not null,
  is_ebike  boolean not null default false
);
create table public.bike_model_parts (
  model_id  int not null references public.bike_models on delete cascade,
  part_type text not null references public.part_types,
  brand     text,
  model     text,
  primary key (model_id, part_type)
);

-- ---------------------------------------------------------------
-- The rider's parts
-- ---------------------------------------------------------------
alter table public.bikes add column if not exists setup_done boolean not null default false;
alter table public.bikes add column if not exists kit text;

create table public.parts (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users on delete cascade,
  bike_id      uuid references public.bikes on delete set null,   -- null: on the shelf
  part_type    text not null references public.part_types,
  brand        text,
  model        text,
  installed_at timestamptz not null default now(),
  retired_at   timestamptz,
  created_at   timestamptz not null default now()
);

-- Which bike a part was on, and when. Rides count toward a part only while it was mounted.
create table public.part_mounts (
  id         bigserial primary key,
  user_id    uuid not null default auth.uid() references auth.users on delete cascade,
  part_id    uuid not null references public.parts on delete cascade,
  bike_id    uuid not null references public.bikes on delete cascade,
  mounted_at timestamptz not null,
  removed_at timestamptz
);
create index part_mounts_part on public.part_mounts (part_id);

create table public.tasks (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users on delete cascade,
  part_id      uuid not null references public.parts on delete cascade,
  template_id  int references public.task_templates on delete set null,
  task         text not null,
  every_hrs    numeric,
  every_mi     numeric,
  every_months numeric,
  on_crash     boolean not null default false,
  last_done_at timestamptz not null,
  basis        text,
  note         text
);
create index tasks_part on public.tasks (part_id);

create table public.service_log (
  id                bigserial primary key,
  user_id           uuid not null default auth.uid() references auth.users on delete cascade,
  part_id           uuid not null references public.parts on delete cascade,
  task              text,                      -- null for a replacement
  action            text not null check (action in ('service','replace')),
  done_at           timestamptz not null,
  measured_wear_pct numeric,
  cost              numeric,
  notes             text,
  predicted_frac    numeric                    -- what the app predicted, to tune the estimates
);

-- ---------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------
alter table public.part_types       enable row level security;
alter table public.kits             enable row level security;
alter table public.task_templates   enable row level security;
alter table public.bike_models      enable row level security;
alter table public.bike_model_parts enable row level security;
alter table public.parts            enable row level security;
alter table public.part_mounts      enable row level security;
alter table public.tasks            enable row level security;
alter table public.service_log      enable row level security;

create policy "read part types"  on public.part_types       for select to authenticated using (true);
create policy "read kits"        on public.kits             for select to authenticated using (true);
create policy "read templates"   on public.task_templates   for select to authenticated using (true);
create policy "read bike models" on public.bike_models      for select to authenticated using (true);
create policy "read model parts" on public.bike_model_parts for select to authenticated using (true);
create policy "own parts"  on public.parts       for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own mounts" on public.part_mounts for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own tasks"  on public.tasks       for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own log"    on public.service_log for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------------------------------------------------------------
-- Wear math: climbing cutoffs depend on the kind of bike
-- (a 160 ft/mile trail lap is normal mountain biking, not a big day)
-- ---------------------------------------------------------------
drop function if exists public.ride_factor(text, text, text, boolean);
drop function if exists public.terrain_of(numeric, numeric);

create or replace function public.terrain_of(elev_ft numeric, dist_mi numeric, bike_kind text)
returns text language sql immutable as $$
  select case
    when coalesce(dist_mi, 0) <= 0 then 'flat'
    when bike_kind = 'mtb' and elev_ft / dist_mi < 100 then 'flat'
    when bike_kind = 'mtb' and elev_ft / dist_mi < 200 then 'rolling'
    when bike_kind = 'mtb' then 'steep'
    when elev_ft / dist_mi < 50  then 'flat'
    when elev_ft / dist_mi < 100 then 'rolling'
    else 'steep' end
$$;

create or replace function public.ride_factor(p_category text, p_condition text, p_terrain text, p_ebike boolean)
returns numeric language sql stable as $$
  select least(2.5,
    coalesce((select value from public.wear_factors where category = p_category and kind = 'condition' and key = p_condition), 1)
  * coalesce((select value from public.wear_factors where category = p_category and kind = 'terrain'   and key = p_terrain), 1)
  * case when p_ebike then coalesce((select value from public.wear_factors where category = p_category and kind = 'ebike' and key = 'yes'), 1) else 1 end)
$$;

-- Dust wears suspension seals, but the intervals already assume normal riding
update public.wear_factors set value = 1.15 where category in ('Fork','Shock') and kind = 'condition' and key = 'dusty';

-- ---------------------------------------------------------------
-- Choosing schedules for a part
-- ---------------------------------------------------------------
create or replace function public.create_tasks(p_part uuid, p_last timestamptz)
returns void language sql security invoker as $$
  with p as (
    select pa.*, b.kind, coalesce(b.is_ebike, false) as is_ebike, pt.template_key
    from public.parts pa
    join public.part_types pt on pt.key = pa.part_type
    left join public.bikes b on b.id = pa.bike_id
    where pa.id = p_part
  ), cand as (
    select t.* from public.task_templates t, p
    where t.template_key = p.template_key
      and (t.bike_kinds is null or p.kind is null or p.kind = any(t.bike_kinds))
      and (t.ebike is null or t.ebike = p.is_ebike)
  ), hit as (
    select exists (select 1 from cand, p where lower(cand.brand) = lower(coalesce(p.brand, ''))
                   and cand.brand not in ('Any', 'Any other')) as h
  )
  insert into public.tasks (user_id, part_id, template_id, task, every_hrs, every_mi, every_months, on_crash, last_done_at, basis, note)
  select p.user_id, p.id, c.id, c.task, c.every_hrs, c.every_mi, c.every_months, c.on_crash, p_last, c.basis, c.note
  from cand c, p, hit
  where (
      c.brand = 'Any'
      or (hit.h and lower(c.brand) = lower(p.brand))
      or (not hit.h and c.brand = 'Any other')
    )
    and (
      c.model_match is null
      or coalesce(p.model, '') ~* c.model_match
      or (c.is_default and not exists (
            select 1 from cand o
            where o.brand = c.brand and o.task = c.task and o.model_match is not null
              and coalesce(p.model, '') ~* o.model_match))
    )
$$;

-- ---------------------------------------------------------------
-- Actions the app calls
-- ---------------------------------------------------------------
-- Build a bike from a parts list: [{"type":"fork","brand":"RockShox","model":"ZEB Ultimate"}, ...]
create or replace function public.setup_bike(p_bike uuid, p_kit text, p_start timestamptz, p_parts jsonb)
returns int language plpgsql security invoker as $$
declare r jsonb; v_id uuid; n int := 0;
begin
  if not exists (select 1 from public.bikes where id = p_bike and user_id = auth.uid()) then
    raise exception 'Bike not found';
  end if;
  update public.bikes set kit = p_kit, setup_done = true,
    kind = coalesce(kind, case p_kit when 'road' then 'road' when 'gravel' then 'gravel' else 'mtb' end)
  where id = p_bike;
  for r in select * from jsonb_array_elements(p_parts) loop
    insert into public.parts (bike_id, part_type, brand, model, installed_at)
    values (p_bike, r->>'type', nullif(trim(r->>'brand'), ''), nullif(trim(r->>'model'), ''), p_start)
    returning id into v_id;
    insert into public.part_mounts (part_id, bike_id, mounted_at) values (v_id, p_bike, p_start);
    perform public.create_tasks(v_id, p_start);
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.add_part(p_bike uuid, p_type text, p_brand text, p_model text, p_at timestamptz)
returns uuid language plpgsql security invoker as $$
declare v_id uuid;
begin
  if not exists (select 1 from public.bikes where id = p_bike and user_id = auth.uid()) then
    raise exception 'Bike not found';
  end if;
  insert into public.parts (bike_id, part_type, brand, model, installed_at)
  values (p_bike, p_type, nullif(trim(p_brand), ''), nullif(trim(p_model), ''), p_at) returning id into v_id;
  insert into public.part_mounts (part_id, bike_id, mounted_at) values (v_id, p_bike, p_at);
  perform public.create_tasks(v_id, p_at);
  return v_id;
end $$;

-- Change brand or model; schedules are re-chosen, keeping dates for tasks with the same name
create or replace function public.update_part(p_part uuid, p_brand text, p_model text)
returns void language plpgsql security invoker as $$
declare v_old jsonb; v_floor timestamptz;
begin
  if not exists (select 1 from public.parts where id = p_part and user_id = auth.uid()) then
    raise exception 'Part not found';
  end if;
  select jsonb_object_agg(task, last_done_at), min(last_done_at) into v_old, v_floor from public.tasks where part_id = p_part;
  v_floor := coalesce(v_floor, (select installed_at from public.parts where id = p_part));
  update public.parts set brand = nullif(trim(p_brand), ''), model = nullif(trim(p_model), '') where id = p_part;
  delete from public.tasks where part_id = p_part;
  perform public.create_tasks(p_part, v_floor);
  if v_old is not null then
    update public.tasks t set last_done_at = (v_old->>t.task)::timestamptz where t.part_id = p_part and v_old ? t.task;
  end if;
end $$;

-- Status of every task on every part the rider has in use
create or replace function public.task_status()
returns table (
  task_id uuid, part_id uuid, bike_id uuid, part_type text, part_label text, grp text, sort int,
  brand text, model text, installed_at timestamptz, task text, basis text, note text,
  every_hrs numeric, every_mi numeric, every_months numeric, last_done_at timestamptz,
  raw_mi numeric, raw_hrs numeric, weighted_mi numeric, weighted_hrs numeric, months numeric,
  crashed_since boolean, frac numeric, lead text, status text
)
language sql stable security invoker as $$
  with u as (
    select t.id, t.part_id, p.bike_id, p.part_type, pt.label, pt.grp, pt.sort, pt.category,
           p.brand, p.model, p.installed_at, t.task, t.basis, t.note,
           t.every_hrs, t.every_mi, t.every_months, t.last_done_at, t.on_crash,
           coalesce(sum(r.distance_mi), 0) as raw_mi,
           coalesce(sum(r.moving_hrs), 0)  as raw_hrs,
           coalesce(sum(r.distance_mi * public.ride_factor(pt.category, r.condition, public.terrain_of(r.elev_gain_ft, r.distance_mi, b.kind), b.is_ebike)), 0) as weighted_mi,
           coalesce(sum(r.moving_hrs  * public.ride_factor(pt.category, r.condition, public.terrain_of(r.elev_gain_ft, r.distance_mi, b.kind), b.is_ebike)), 0) as weighted_hrs,
           extract(epoch from (now() - t.last_done_at)) / (86400 * 30.44) as months,
           coalesce(bool_or(r.crashed or r.travel is not null), false) as crashed_since
    from public.tasks t
    join public.parts p on p.id = t.part_id and p.retired_at is null
    join public.part_types pt on pt.key = p.part_type
    left join public.part_mounts m on m.part_id = p.id
    left join public.bikes b on b.id = m.bike_id
    left join public.rides r on r.bike_id = m.bike_id
      and r.start_at >= greatest(m.mounted_at, t.last_done_at)
      and (m.removed_at is null or r.start_at < m.removed_at)
    where t.user_id = auth.uid()
    group by t.id, p.id, pt.key
  ), f as (
    select u.*,
      greatest(
        coalesce(weighted_mi  / nullif(every_mi, 0), 0),
        coalesce(weighted_hrs / nullif(every_hrs, 0), 0),
        coalesce(months       / nullif(every_months, 0), 0),
        case when on_crash and crashed_since then 1 else 0 end) as frac,
      case
        when on_crash and crashed_since then 'event'
        when every_mi is not null and coalesce(weighted_mi/nullif(every_mi,0),0) >= greatest(coalesce(weighted_hrs/nullif(every_hrs,0),0), coalesce(months/nullif(every_months,0),0)) then 'mi'
        when every_hrs is not null and coalesce(weighted_hrs/nullif(every_hrs,0),0) >= coalesce(months/nullif(every_months,0),0) then 'hrs'
        when every_months is not null then 'mo'
        else null end as lead
    from u
  )
  select id, part_id, bike_id, part_type, label, grp, sort, brand, model, installed_at, task, basis, note,
         every_hrs, every_mi, every_months, last_done_at,
         round(raw_mi,1), round(raw_hrs,1), round(weighted_mi,1), round(weighted_hrs,1), round(months,1),
         crashed_since, round(frac,3), lead,
         case when frac >= 1 then 'due' when frac >= 0.8 then 'soon' else 'ok' end
  from f
  order by frac desc
$$;

-- A task was done: record it and restart its count
create or replace function public.log_task(p_task uuid, p_done_at timestamptz default now(),
  p_wear numeric default null, p_cost numeric default null, p_notes text default null)
returns void language plpgsql security invoker as $$
declare v_frac numeric; v_part uuid; v_task text;
begin
  select frac, part_id, task into v_frac, v_part, v_task from public.task_status() where task_id = p_task;
  if not found then raise exception 'Task not found'; end if;
  insert into public.service_log (part_id, task, action, done_at, measured_wear_pct, cost, notes, predicted_frac)
  values (v_part, v_task, 'service', p_done_at, p_wear, p_cost, p_notes, v_frac);
  update public.tasks set last_done_at = p_done_at where id = p_task;
end $$;

-- A part was replaced: retire it, put a new one of the same type in its place
create or replace function public.replace_part(p_part uuid, p_done_at timestamptz default now(),
  p_brand text default null, p_model text default null,
  p_wear numeric default null, p_cost numeric default null, p_notes text default null)
returns uuid language plpgsql security invoker as $$
declare v_old public.parts; v_new uuid; v_frac numeric;
begin
  select * into v_old from public.parts where id = p_part and user_id = auth.uid() and retired_at is null;
  if not found then raise exception 'Part not found'; end if;
  select max(frac) into v_frac from public.task_status() where part_id = p_part;
  insert into public.service_log (part_id, task, action, done_at, measured_wear_pct, cost, notes, predicted_frac)
  values (p_part, null, 'replace', p_done_at, p_wear, p_cost, p_notes, v_frac);
  update public.parts set retired_at = p_done_at where id = p_part;
  update public.part_mounts set removed_at = p_done_at where part_id = p_part and removed_at is null;
  insert into public.parts (bike_id, part_type, brand, model, installed_at)
  values (v_old.bike_id, v_old.part_type,
          coalesce(nullif(trim(p_brand), ''), v_old.brand), coalesce(nullif(trim(p_model), ''), v_old.model), p_done_at)
  returning id into v_new;
  if v_old.bike_id is not null then
    insert into public.part_mounts (part_id, bike_id, mounted_at) values (v_new, v_old.bike_id, p_done_at);
  end if;
  perform public.create_tasks(v_new, p_done_at);
  return v_new;
end $$;

-- Move a part to another bike, or to the shelf (p_bike null)
create or replace function public.move_part(p_part uuid, p_bike uuid, p_at timestamptz default now())
returns void language plpgsql security invoker as $$
begin
  if not exists (select 1 from public.parts where id = p_part and user_id = auth.uid() and retired_at is null) then
    raise exception 'Part not found';
  end if;
  if p_bike is not null and not exists (select 1 from public.bikes where id = p_bike and user_id = auth.uid()) then
    raise exception 'Bike not found';
  end if;
  update public.part_mounts set removed_at = p_at where part_id = p_part and removed_at is null;
  update public.parts set bike_id = p_bike where id = p_part;
  if p_bike is not null then
    insert into public.part_mounts (part_id, bike_id, mounted_at) values (p_part, p_bike, p_at);
  end if;
end $$;

-- ---------------------------------------------------------------
-- Access grants (newer Supabase projects don't add these on their own)
-- ---------------------------------------------------------------
grant select on public.part_types, public.kits, public.task_templates, public.bike_models, public.bike_model_parts to authenticated;
grant select, insert, update, delete on public.parts, public.part_mounts, public.tasks, public.service_log to authenticated;
grant usage on sequence public.part_mounts_id_seq, public.service_log_id_seq to authenticated;
grant execute on function public.terrain_of(numeric, numeric, text), public.ride_factor(text, text, text, boolean),
  public.create_tasks(uuid, timestamptz), public.setup_bike(uuid, text, timestamptz, jsonb),
  public.add_part(uuid, text, text, text, timestamptz), public.update_part(uuid, text, text),
  public.task_status(), public.log_task(uuid, timestamptz, numeric, numeric, text),
  public.replace_part(uuid, timestamptz, text, text, numeric, numeric, text), public.move_part(uuid, uuid, timestamptz)
  to authenticated;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
