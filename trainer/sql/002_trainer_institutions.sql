-- Per-institution trainer state: optional call script (for new institutions) + last build.
create table if not exists public.trainer_institutions (
  institution_id uuid primary key references public.institutions(id) on delete cascade,
  script text,
  mode text,               -- real | script | none
  calls_at_build int,
  seeds int,
  built_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);
revoke all on public.trainer_institutions from anon, authenticated;
grant all on public.trainer_institutions to service_role;

-- Long (>= 400 chars) transcripts per institution name: all, and since _cut.
create or replace function public.trainer_call_counts(_cut timestamptz)
returns table (institution_name text, n_all bigint, n_since bigint)
language sql stable security definer set search_path = public as $$
  select institution_name, count(*), count(*) filter (where call_at >= _cut)
  from call_transcripts where length(transcript) >= 400 and coalesce(institution_name, '') <> ''
  group by 1
$$;
revoke all on function public.trainer_call_counts(timestamptz) from public, anon, authenticated;
grant execute on function public.trainer_call_counts(timestamptz) to service_role;
