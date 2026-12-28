-- AI donor trainer: one run = one "start training" (>= 3 calls, pass = average of the last 3 >= 70).
create table if not exists public.trainer_runs (
  id uuid primary key default gen_random_uuid(),
  rep_email text not null,
  rep_user_id text,
  institution text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  calls int not null default 0,
  avg_last3 numeric,
  passed boolean not null default false
);
create table if not exists public.trainer_calls (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.trainer_runs(id) on delete cascade,
  rep_email text not null,
  call_no int not null,
  engine text,
  persona jsonb,          -- random name/age/city + the anonymised real-donor seed it was built on
  transcript jsonb,
  score int,
  result jsonb,           -- full feedback from the scorer
  cost jsonb,
  duration_sec numeric,
  created_at timestamptz not null default now()
);
create index if not exists trainer_calls_run on public.trainer_calls(run_id);
create index if not exists trainer_runs_rep on public.trainer_runs(rep_email, started_at desc);
-- server-side only (trainer server uses the service role); not readable from the browser
revoke all on public.trainer_runs, public.trainer_calls from anon, authenticated;
grant all on public.trainer_runs, public.trainer_calls to service_role;
