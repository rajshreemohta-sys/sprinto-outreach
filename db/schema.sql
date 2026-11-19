-- Sprinto outreach agent schema
create table if not exists companies (
  id uuid primary key default gen_random_uuid(),
  domain text not null unique,
  name text,
  status text not null default 'queued',          -- queued | running | done | error
  current_step int not null default 0,            -- 0..7
  verdict text,                                   -- qualified | rejected | escalated
  reasons jsonb default '[]'::jsonb,
  signals jsonb default '[]'::jsonb,
  checks jsonb default '[]'::jsonb,
  extracted_data jsonb,
  scrape_meta jsonb,
  lookups jsonb default '[]'::jsonb,
  lookups_used int not null default 0,
  poc jsonb,
  pain_points jsonb,
  email jsonb,
  sent_status text,                               -- not_applicable | pending | sent | send_failed
  sent_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  g3 jsonb,                                       -- certification gate result, carried from phase 1 to phase 2
  next_phase smallint,                            -- work queue: 1 = steps 1-4 pending, 2 = steps 5-7 pending, null = nothing to do
  lease_until timestamptz,                        -- a worker holds the row until this time; expired lease = retry
  attempts smallint not null default 0,           -- tries of the current phase (2 max, then error)
  run_started_at timestamptz                      -- when a worker first picked this run up (6-min cap, 10-min stuck sweep)
);
create index if not exists companies_queue_idx on companies (created_at) where next_phase is not null;

create table if not exists decision_log (
  id bigserial primary key,
  company_id uuid not null references companies(id) on delete cascade,
  step int not null check (step between 1 and 7),
  decision text not null,
  reason text,
  created_at timestamptz not null default now()
);
create index if not exists decision_log_company_idx on decision_log(company_id, created_at);

create table if not exists hunter_cache (
  domain text primary key,
  response jsonb not null,
  created_at timestamptz not null default now()
);

-- One row per company run started (re-runs included); used for the daily run limit.
create table if not exists run_events (
  id bigserial primary key,
  domain text not null,
  created_at timestamptz not null default now()
);
create index if not exists run_events_created_idx on run_events (created_at);

-- Lock tables from any anon/authenticated roles; the app connects with the owner role.
alter table companies enable row level security;
alter table decision_log enable row level security;
alter table hunter_cache enable row level security;
alter table run_events enable row level security;
