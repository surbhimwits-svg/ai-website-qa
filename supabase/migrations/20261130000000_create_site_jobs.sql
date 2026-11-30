-- =============================================================================
-- Migration: Full Website Testing - site_jobs + site_job_pages
-- =============================================================================
-- Website jobs (Fast Website Scan + Deep Testing) are saved here so every server
-- instance (Vercel function) can read them, and a job that outlives one function
-- invocation is continued by another one.
--
-- Access model (same as audit_jobs):
--   * RLS is enabled with NO policies, so anon / authenticated cannot read or write.
--   * Only the server (service_role / secret key, which bypasses RLS) has access.
-- This script is idempotent and safe to re-run.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. site_jobs: one row per website job
-- -----------------------------------------------------------------------------
create table if not exists public.site_jobs (
  id                uuid        primary key,
  doc               jsonb       not null,            -- job state (settings, discovery, page rows, Deep Testing rows, log)
  active            boolean     not null default true, -- discovery / Fast Scan / Deep Testing not finished yet
  owner             text,                            -- server instance currently running the job (null = nobody)
  heartbeat_at      timestamptz,                     -- last liveness ping from the owner
  cancel_requested  boolean     not null default false,
  client_sid        text,                            -- browser session cookie (fairness limits only)
  client_ip         text,                            -- client address from the proxy (fairness limits only)
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  expires_at        timestamptz not null default (now() + interval '48 hours')
);

comment on table public.site_jobs is 'Full Website Testing jobs. Server-only access (service role).';

create index if not exists site_jobs_active_idx     on public.site_jobs (active) where active;
create index if not exists site_jobs_expires_at_idx on public.site_jobs (expires_at);
create index if not exists site_jobs_created_at_idx on public.site_jobs (created_at);

-- -----------------------------------------------------------------------------
-- 2. site_job_pages: one row per finished page (saved as soon as it finishes)
-- -----------------------------------------------------------------------------
create table if not exists public.site_job_pages (
  job_id    uuid        not null references public.site_jobs (id) on delete cascade,
  stage     text        not null constraint site_job_pages_stage_check check (stage in ('fast', 'deep')),
  no        integer     not null,
  page      jsonb       not null,   -- the page row (outcome, summary counts)
  report    jsonb,                  -- the page's full audit report (null when the page has none)
  saved_at  timestamptz not null default now(),
  primary key (job_id, stage, no)
);

comment on table public.site_job_pages is 'Finished pages of Full Website Testing jobs. Server-only access (service role).';

-- -----------------------------------------------------------------------------
-- 3. Keep updated_at current on every UPDATE of site_jobs
-- -----------------------------------------------------------------------------
create or replace function public.site_jobs_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists site_jobs_set_updated_at on public.site_jobs;
create trigger site_jobs_set_updated_at
  before update on public.site_jobs
  for each row
  execute function public.site_jobs_set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. Row Level Security: enabled, no policies => no anon/authenticated access
-- -----------------------------------------------------------------------------
alter table public.site_jobs      enable row level security;
alter table public.site_job_pages enable row level security;

revoke all on table public.site_jobs      from anon, authenticated;
revoke all on table public.site_job_pages from anon, authenticated;
revoke all on function public.site_jobs_set_updated_at() from public, anon, authenticated;

GRANT USAGE ON SCHEMA public TO service_role;

GRANT ALL PRIVILEGES ON TABLE
  public.site_jobs,
  public.site_job_pages
TO service_role;

commit;
