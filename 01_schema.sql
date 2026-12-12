-- Ride Ready: Phase 1 database
-- Paste this whole file into Supabase > SQL Editor and press Run.
-- Then run 02_catalog.sql the same way.

-- ---------------------------------------------------------------
-- Strava connection (only the server functions can read these)
-- ---------------------------------------------------------------
create table public.strava_accounts (
  user_id        uuid primary key references auth.users on delete cascade,
  athlete_id     bigint not null unique,
  access_token   text not null,
  refresh_token  text not null,
  expires_at     timestamptz not null,
  last_synced_at timestamptz
);

create table public.oauth_states (
  state      text primary key,
  user_id    uuid not null references auth.users on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------
-- Interval catalog and wear multipliers (shared, read-only to users)
-- ---------------------------------------------------------------
create table public.catalog (
  id           serial primary key,
  category     text not null,   -- Fork, Shock, Dropper, Brakes, Drivetrain, Wheels, Frame, E-bike
  brand        text not null,   -- a brand, or 'Any' / 'Any other' for defaults
  service      text not null,
  every_hrs    numeric,
  every_mi     numeric,
  every_months numeric,
  basis        text not null check (basis in ('Manufacturer','Reported','Shop default')),
  applies_to   text,
  note         text,
  source_url   text,
  on_crash     boolean not null default false  -- due right away after a crash or tip-over
);

-- One row per (part category, kind of factor, value).
-- kind: 'condition' (dry, dusty, wet, mud), 'terrain' (flat, rolling, steep), 'ebike' (yes)
-- These are starting guesses to tune with real wear readings.
create table public.wear_factors (
  category text not null,
  kind     text not null,
  key      text not null,
  value    numeric not null check (value > 0),
  primary key (category, kind, key)
);

-- ---------------------------------------------------------------
-- The rider's bikes, rides and parts
-- ---------------------------------------------------------------
create table public.bikes (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users on delete cascade,
  strava_gear_id  text,
  name            text not null,
  kind            text check (kind in ('mtb','road','gravel')),
  is_ebike        boolean not null default false,
  usual_condition text not null default 'dry' check (usual_condition in ('dry','dusty')),
  retired         boolean not null default false,
  created_at      timestamptz not null default now(),
  unique (user_id, strava_gear_id)
);

-- Which bike a ride counts toward when Strava has no bike set on it
create table public.ride_rules (
  user_id    uuid not null default auth.uid() references auth.users on delete cascade,
  sport_type text not null,
  bike_id    uuid references public.bikes on delete set null,  -- null with skip=false: leave unassigned
  skip       boolean not null default false,
  primary key (user_id, sport_type)
);

create table public.rides (
  id               bigint primary key,       -- the Strava activity id
  user_id          uuid not null references auth.users on delete cascade,
  bike_id          uuid references public.bikes on delete set null,
  strava_gear_id   text,
  name             text,
  sport_type       text not null,
  start_at         timestamptz not null,
  distance_mi      numeric not null default 0,
  moving_hrs       numeric not null default 0,
  elev_gain_ft     numeric not null default 0,
  kilojoules       numeric,
  lat              numeric,                  -- rounded to about 7 miles before storing
  lng              numeric,
  rain_mm_48h      numeric,                  -- rain on the ride day and the day before
  condition        text not null default 'dry' check (condition in ('dry','dusty','wet','mud')),
  condition_source text not null default 'auto' check (condition_source in ('auto','manual')),
  assigned_by      text not null default 'rule' check (assigned_by in ('gear','rule','manual','skip','none')),
  crashed          boolean not null default false,
  travel           text check (travel in ('car_rack','flight'))
);
create index rides_bike_start on public.rides (bike_id, start_at);
create index rides_user_start on public.rides (user_id, start_at desc);

create table public.components (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users on delete cascade,
  bike_id         uuid not null references public.bikes on delete cascade,
  catalog_id      int references public.catalog on delete set null,
  category        text not null,
  brand           text,
  model           text,
  service         text not null,
  every_hrs       numeric,
  every_mi        numeric,
  every_months    numeric,
  on_crash        boolean not null default false,
  last_service_at timestamptz not null default now(),
  created_at      timestamptz not null default now()
);

create table public.service_log (
  id                bigserial primary key,
  user_id           uuid not null default auth.uid() references auth.users on delete cascade,
  component_id      uuid not null references public.components on delete cascade,
  done_at           timestamptz not null default now(),
  measured_wear_pct numeric,   -- e.g. chain checker reading, 0.5 = 0.5%
  cost              numeric,
  notes             text,
  -- what the app predicted at the moment of service, to compare against real wear later
  predicted_frac    numeric
);

-- ---------------------------------------------------------------
-- Security: each rider sees only their own rows
-- ---------------------------------------------------------------
alter table public.strava_accounts enable row level security;  -- no policies: server only
alter table public.oauth_states    enable row level security;  -- no policies: server only
alter table public.catalog         enable row level security;
alter table public.wear_factors    enable row level security;
alter table public.bikes           enable row level security;
alter table public.ride_rules      enable row level security;
alter table public.rides           enable row level security;
alter table public.components      enable row level security;
alter table public.service_log     enable row level security;

create policy "read catalog"      on public.catalog      for select to authenticated using (true);
create policy "read wear factors" on public.wear_factors for select to authenticated using (true);
create policy "own bikes"       on public.bikes       for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own rules"       on public.ride_rules  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own rides"       on public.rides       for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own components"  on public.components  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own service log" on public.service_log for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------------------------------------------------------------
-- Wear math
-- ---------------------------------------------------------------
-- Terrain from climbing per mile
create or replace function public.terrain_of(elev_ft numeric, dist_mi numeric)
returns text language sql immutable as $$
  select case
    when coalesce(dist_mi, 0) <= 0 then 'flat'
    when elev_ft / dist_mi < 50  then 'flat'
    when elev_ft / dist_mi < 100 then 'rolling'
    else 'steep' end
$$;

-- How much one ride counts toward one part category, capped at 2.5x
create or replace function public.ride_factor(p_category text, p_condition text, p_terrain text, p_ebike boolean)
returns numeric language sql stable as $$
  select least(2.5,
    coalesce((select value from public.wear_factors where category = p_category and kind = 'condition' and key = p_condition), 1)
  * coalesce((select value from public.wear_factors where category = p_category and kind = 'terrain'   and key = p_terrain), 1)
  * case when p_ebike then coalesce((select value from public.wear_factors where category = p_category and kind = 'ebike' and key = 'yes'), 1) else 1 end)
$$;

-- Status of every part on the signed-in rider's bikes
create or replace function public.component_status()
returns table (
  component_id uuid, bike_id uuid, category text, brand text, model text, service text,
  every_hrs numeric, every_mi numeric, every_months numeric, last_service_at timestamptz,
  raw_mi numeric, raw_hrs numeric, weighted_mi numeric, weighted_hrs numeric, months numeric,
  crashed_since boolean, frac numeric, lead text, status text
)
language sql stable security invoker as $$
  with u as (
    select c.id, c.bike_id, c.category, c.brand, c.model, c.service,
           c.every_hrs, c.every_mi, c.every_months, c.last_service_at, c.on_crash,
           coalesce(sum(r.distance_mi), 0) as raw_mi,
           coalesce(sum(r.moving_hrs), 0)  as raw_hrs,
           coalesce(sum(r.distance_mi * public.ride_factor(c.category, r.condition, public.terrain_of(r.elev_gain_ft, r.distance_mi), b.is_ebike)), 0) as weighted_mi,
           coalesce(sum(r.moving_hrs  * public.ride_factor(c.category, r.condition, public.terrain_of(r.elev_gain_ft, r.distance_mi), b.is_ebike)), 0) as weighted_hrs,
           extract(epoch from (now() - c.last_service_at)) / (86400 * 30.44) as months,
           coalesce(bool_or(r.crashed or r.travel is not null), false) as crashed_since
    from public.components c
    join public.bikes b on b.id = c.bike_id
    left join public.rides r on r.bike_id = c.bike_id and r.start_at >= c.last_service_at
    where c.user_id = auth.uid()
    group by c.id, b.is_ebike
  ), f as (
    select u.*,
      greatest(
        coalesce(weighted_mi  / nullif(every_mi, 0), 0),
        coalesce(weighted_hrs / nullif(every_hrs, 0), 0),
        coalesce(months       / nullif(every_months, 0), 0),
        case when on_crash and crashed_since then 1 else 0 end
      ) as frac,
      case
        when on_crash and crashed_since then 'event'
        when coalesce(weighted_mi / nullif(every_mi,0),0) >= greatest(coalesce(weighted_hrs/nullif(every_hrs,0),0), coalesce(months/nullif(every_months,0),0)) and every_mi is not null then 'mi'
        when coalesce(weighted_hrs/nullif(every_hrs,0),0) >= coalesce(months/nullif(every_months,0),0) and every_hrs is not null then 'hrs'
        when every_months is not null then 'mo'
        else null end as lead
    from u
  )
  select id, bike_id, category, brand, model, service, every_hrs, every_mi, every_months, last_service_at,
         round(raw_mi,1), round(raw_hrs,1), round(weighted_mi,1), round(weighted_hrs,1), round(months,1),
         crashed_since, round(frac,3), lead,
         case when frac >= 1 then 'due' when frac >= 0.8 then 'soon' else 'ok' end
  from f
  order by frac desc
$$;

-- Log a service: records it, keeps what the app predicted, and restarts the count
create or replace function public.log_service(p_component uuid, p_done_at timestamptz default now(),
  p_wear numeric default null, p_cost numeric default null, p_notes text default null)
returns void language plpgsql security invoker as $$
declare v_frac numeric;
begin
  select frac into v_frac from public.component_status() where component_id = p_component;
  if not found then raise exception 'Part not found'; end if;
  insert into public.service_log (component_id, done_at, measured_wear_pct, cost, notes, predicted_frac)
  values (p_component, p_done_at, p_wear, p_cost, p_notes, v_frac);
  update public.components set last_service_at = p_done_at where id = p_component;
end $$;

-- Guess each new bike's type from the rides on it (the rider can change it after)
create or replace function public.infer_bike_kinds(p_user uuid)
returns void language sql security definer set search_path = public as $$
  update public.bikes b set
    kind = s.kind,
    is_ebike = s.ebike
  from (
    select bike_id,
      case mode() within group (order by sport_type)
        when 'MountainBikeRide' then 'mtb' when 'EMountainBikeRide' then 'mtb'
        when 'GravelRide' then 'gravel' else 'road' end as kind,
      avg(case when sport_type in ('EBikeRide','EMountainBikeRide') then 1 else 0 end) > 0.5 as ebike
    from public.rides where user_id = p_user and bike_id is not null
      and sport_type <> 'VirtualRide'
    group by bike_id
  ) s
  where b.id = s.bike_id and b.user_id = p_user and b.kind is null
$$;
revoke all on function public.infer_bike_kinds(uuid) from public, authenticated, anon;

-- Is Strava connected? (lets the app ask without seeing tokens)
create or replace function public.strava_status()
returns table (athlete_id bigint, last_synced_at timestamptz)
language sql stable security definer set search_path = public as $$
  select athlete_id, last_synced_at from public.strava_accounts where user_id = auth.uid()
$$;
revoke all on function public.strava_status() from public;
grant execute on function public.strava_status() to authenticated;

-- ---------------------------------------------------------------
-- Access for the app. Newer Supabase projects don't grant this automatically.
-- The security rules above still limit each rider to their own rows.
-- ---------------------------------------------------------------
grant usage on schema public to authenticated, service_role;
grant select on public.catalog, public.wear_factors to authenticated;
grant select, insert, update, delete on public.bikes, public.ride_rules, public.rides, public.components, public.service_log to authenticated;
grant usage on sequence public.service_log_id_seq to authenticated;
grant execute on function public.terrain_of(numeric, numeric), public.ride_factor(text, text, text, boolean),
  public.component_status(), public.log_service(uuid, timestamptz, numeric, numeric, text) to authenticated;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on function public.infer_bike_kinds(uuid) to service_role;

-- ---------------------------------------------------------------
-- Starting wear multipliers (guesses to tune with Scott and real wear data)
-- ---------------------------------------------------------------
insert into public.wear_factors (category, kind, key, value) values
  ('Drivetrain','condition','dusty',1.2), ('Drivetrain','condition','wet',1.5), ('Drivetrain','condition','mud',1.8),
  ('Drivetrain','terrain','rolling',1.15), ('Drivetrain','terrain','steep',1.3), ('Drivetrain','ebike','yes',1.5),
  ('Brakes','condition','dusty',1.2), ('Brakes','condition','wet',2.0), ('Brakes','condition','mud',2.5),
  ('Brakes','terrain','rolling',1.1), ('Brakes','terrain','steep',1.25), ('Brakes','ebike','yes',1.3),
  ('Fork','condition','dusty',1.3), ('Fork','condition','wet',1.3), ('Fork','condition','mud',1.5),
  ('Fork','terrain','rolling',1.1), ('Fork','terrain','steep',1.25),
  ('Shock','condition','dusty',1.3), ('Shock','condition','wet',1.3), ('Shock','condition','mud',1.5),
  ('Shock','terrain','rolling',1.1), ('Shock','terrain','steep',1.25),
  ('Dropper','condition','dusty',1.2), ('Dropper','condition','wet',1.2), ('Dropper','condition','mud',1.3),
  ('Wheels','condition','wet',1.3), ('Wheels','condition','mud',1.5),
  ('Frame','condition','wet',1.3), ('Frame','condition','mud',1.5);
