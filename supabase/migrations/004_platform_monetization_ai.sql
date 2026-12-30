-- HuntGrid Platform Monetization, Subscriptions, DeepSeek AI Metering,
-- Student Verification, Employer Revenue, Partnerships & Admin Control Schema (004)
--
-- Builds on 001_huntgrid_schema.sql, 002_huntgrid_production_security.sql,
-- and 003_security_hardening.sql.
--
-- Rollback / recovery note:
--   All objects introduced here are additive and prefixed with `huntgrid_` (or in
--   `huntgrid_private`). Rolling back drops tables in reverse dependency order
--   and removes the private `huntgrid-student-docs` storage bucket policies.

create schema if not exists huntgrid_private;
revoke all on schema huntgrid_private from PUBLIC, anon, authenticated;

-- 1. Role-Based Access Control (server/admin managed; users may only read own row)
create table if not exists public.huntgrid_user_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'job_seeker' check (role in ('job_seeker', 'employer', 'admin')),
  suspended boolean not null default false,
  suspended_reason text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.huntgrid_user_roles enable row level security;

create or replace function huntgrid_private.is_admin()
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.huntgrid_user_roles
    where user_id = (select auth.uid())
      and role = 'admin'
      and suspended = false
  );
$$;

revoke execute on function huntgrid_private.is_admin() from PUBLIC, anon;
grant execute on function huntgrid_private.is_admin() to authenticated, service_role;

drop policy if exists "huntgrid_user_roles_select_own" on public.huntgrid_user_roles;
create policy "huntgrid_user_roles_select_own"
  on public.huntgrid_user_roles
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_user_roles from anon, authenticated;

-- 2. Subscription Plans (ZAR pricing, daily AI chat & AI search allowances)
create table if not exists public.huntgrid_subscription_plans (
  plan_code text primary key check (plan_code in ('free', 'student', 'plus')),
  display_name text not null,
  price_zar_cents integer not null check (price_zar_cents >= 0),
  billing_interval text not null default 'monthly' check (billing_interval in ('monthly')),
  daily_chat_limit integer not null check (daily_chat_limit >= 0),
  daily_search_limit integer not null check (daily_search_limit >= 0),
  requires_student_verification boolean not null default false,
  description text not null default '',
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.huntgrid_subscription_plans enable row level security;

drop policy if exists "huntgrid_plans_public_read" on public.huntgrid_subscription_plans;
create policy "huntgrid_plans_public_read"
  on public.huntgrid_subscription_plans
  for select
  to anon, authenticated
  using (active = true or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_subscription_plans from anon, authenticated;

insert into public.huntgrid_subscription_plans (
  plan_code, display_name, price_zar_cents, billing_interval,
  daily_chat_limit, daily_search_limit, requires_student_verification, description
)
values
  ('free', 'Free Plan', 0, 'monthly', 10, 5, false,
   'Unlimited manual job search, filters, CV tools, and 10 AI messages + 5 AI searches daily.'),
  ('student', 'HuntGrid Student', 2999, 'monthly', 20, 10, true,
   'Discounted student plan (requires verified student status) with 20 AI messages + 10 AI searches daily.'),
  ('plus', 'HuntGrid Plus', 4499, 'monthly', 30, 15, false,
   'Higher daily AI allowances: 30 AI messages + 15 AI searches daily alongside all free tools.')
on conflict (plan_code) do nothing;

-- 3. User Subscriptions (server-only mutation; users cannot self-upgrade)
create table if not exists public.huntgrid_user_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  plan_code text not null references public.huntgrid_subscription_plans(plan_code),
  status text not null default 'active'
    check (status in ('active', 'past_due', 'grace_period', 'canceled', 'expired')),
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  grace_until timestamptz,
  paystack_customer_code text,
  paystack_subscription_code text,
  paystack_email_token text,
  updated_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_user_subs_plan_code
  on public.huntgrid_user_subscriptions (plan_code);
create index if not exists idx_huntgrid_user_subs_status_end
  on public.huntgrid_user_subscriptions (status, current_period_end);

alter table public.huntgrid_user_subscriptions enable row level security;

drop policy if exists "huntgrid_user_subs_read_own" on public.huntgrid_user_subscriptions;
create policy "huntgrid_user_subs_read_own"
  on public.huntgrid_user_subscriptions
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_user_subscriptions from anon, authenticated;

-- 4. Atomic Server-Side AI Daily Usage & Reservations (Africa/Johannesburg date key)
create table if not exists public.huntgrid_ai_daily_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_date_za text not null, -- YYYY-MM-DD in Africa/Johannesburg
  chat_reserved integer not null default 0 check (chat_reserved >= 0),
  chat_used integer not null default 0 check (chat_used >= 0),
  search_reserved integer not null default 0 check (search_reserved >= 0),
  search_used integer not null default 0 check (search_used >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, usage_date_za)
);

alter table public.huntgrid_ai_daily_usage enable row level security;

drop policy if exists "huntgrid_ai_daily_usage_read_own" on public.huntgrid_ai_daily_usage;
create policy "huntgrid_ai_daily_usage_read_own"
  on public.huntgrid_ai_daily_usage
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_ai_daily_usage from anon, authenticated;

create table if not exists public.huntgrid_ai_reservations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_date_za text not null,
  quota_type text not null check (quota_type in ('chat', 'search')),
  status text not null default 'reserved' check (status in ('reserved', 'committed', 'released')),
  created_at timestamptz not null default now(),
  finalized_at timestamptz
);

create index if not exists idx_huntgrid_ai_reservations_user_date
  on public.huntgrid_ai_reservations (user_id, usage_date_za);

alter table public.huntgrid_ai_reservations enable row level security;

drop policy if exists "huntgrid_ai_reservations_read_own" on public.huntgrid_ai_reservations;
create policy "huntgrid_ai_reservations_read_own"
  on public.huntgrid_ai_reservations
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_ai_reservations from anon, authenticated;

-- 5. AI Request & Cost Telemetry (zero raw PII/conversation storage)
create table if not exists public.huntgrid_ai_request_logs (
  id bigserial primary key,
  user_id uuid references auth.users(id) on delete set null,
  provider text not null,
  model text not null,
  task_type text not null,
  request_type text not null check (request_type in ('chat', 'search', 'internal')),
  status text not null check (status in ('succeeded', 'failed', 'rate_limited', 'blocked')),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  estimated_cost_zar numeric(12, 6) not null default 0 check (estimated_cost_zar >= 0),
  provider_request_id text,
  latency_ms integer,
  error_code text,
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_ai_logs_user_created
  on public.huntgrid_ai_request_logs (user_id, created_at desc);
create index if not exists idx_huntgrid_ai_logs_created_status
  on public.huntgrid_ai_request_logs (created_at desc, status);

alter table public.huntgrid_ai_request_logs enable row level security;

drop policy if exists "huntgrid_ai_logs_admin_read" on public.huntgrid_ai_request_logs;
create policy "huntgrid_ai_logs_admin_read"
  on public.huntgrid_ai_request_logs
  for select
  to authenticated
  using ((select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_ai_request_logs from anon, authenticated;

-- 6. AI & Operational Platform Settings (singleton row id = 1)
create table if not exists public.huntgrid_ai_platform_settings (
  id integer primary key check (id = 1),
  ai_enabled boolean not null default true,
  default_provider text not null default 'deepseek',
  lightweight_model text not null default 'deepseek-chat',
  complex_model text not null default 'deepseek-chat',
  daily_spend_cap_zar numeric(12, 2) not null default 500.00,
  monthly_spend_cap_zar numeric(12, 2) not null default 10000.00,
  input_cost_per_1m_zar numeric(12, 4) not null default 5.2000,
  output_cost_per_1m_zar numeric(12, 4) not null default 20.8000,
  hosting_monthly_cost_zar numeric(12, 2) not null default 0.00,
  database_monthly_cost_zar numeric(12, 2) not null default 0.00,
  payment_fee_percent numeric(6, 4) not null default 0.0290,
  payment_fee_fixed_zar numeric(8, 2) not null default 1.00,
  other_operating_monthly_cost_zar numeric(12, 2) not null default 0.00,
  updated_at timestamptz not null default now()
);

alter table public.huntgrid_ai_platform_settings enable row level security;

drop policy if exists "huntgrid_ai_settings_admin_read" on public.huntgrid_ai_platform_settings;
create policy "huntgrid_ai_settings_admin_read"
  on public.huntgrid_ai_platform_settings
  for select
  to authenticated
  using ((select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_ai_platform_settings from anon, authenticated;

insert into public.huntgrid_ai_platform_settings (id) values (1) on conflict (id) do nothing;

-- 7. Student Verification (private evidence + annual reverification + POPIA retention)
create table if not exists public.huntgrid_student_verifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  institution_name text not null,
  student_number_masked text not null default '',
  institution_email text not null default '',
  evidence_type text not null
    check (evidence_type in ('student_card', 'registration_letter', 'enrollment_document', 'university_email', 'other_approved')),
  storage_path text,
  file_name text not null default '',
  mime_type text not null default '',
  file_size_bytes integer not null default 0 check (file_size_bytes >= 0),
  status text not null default 'pending_review'
    check (status in ('not_submitted', 'pending_review', 'approved', 'rejected', 'expired', 'requires_resubmission')),
  submitted_at timestamptz not null default now(),
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  review_notes text not null default '',
  expires_at timestamptz,
  document_deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_student_verif_status
  on public.huntgrid_student_verifications (status, submitted_at desc);
create index if not exists idx_huntgrid_student_verif_reviewed_by
  on public.huntgrid_student_verifications (reviewed_by);

alter table public.huntgrid_student_verifications enable row level security;

drop policy if exists "huntgrid_student_verif_read_own_or_admin" on public.huntgrid_student_verifications;
create policy "huntgrid_student_verif_read_own_or_admin"
  on public.huntgrid_student_verifications
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_student_verifications from anon, authenticated;

create table if not exists public.huntgrid_student_verification_history (
  id bigserial primary key,
  verification_id uuid not null references public.huntgrid_student_verifications(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  previous_status text,
  new_status text not null,
  actor_user_id uuid references auth.users(id) on delete set null,
  notes text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_student_verif_hist_verif_id
  on public.huntgrid_student_verification_history (verification_id, created_at desc);
create index if not exists idx_huntgrid_student_verif_hist_user_id
  on public.huntgrid_student_verification_history (user_id);

alter table public.huntgrid_student_verification_history enable row level security;

drop policy if exists "huntgrid_student_verif_hist_read" on public.huntgrid_student_verification_history;
create policy "huntgrid_student_verif_hist_read"
  on public.huntgrid_student_verification_history
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_student_verification_history from anon, authenticated;

-- Private storage bucket for student evidence (never public, never exposed to DeepSeek)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'huntgrid-student-docs',
  'huntgrid-student-docs',
  false,
  5242880,
  array['application/pdf', 'image/jpeg', 'image/png']
)
on conflict (id) do update
set public = false,
    file_size_limit = 5242880;

drop policy if exists "huntgrid_student_docs_owner_or_admin_select" on storage.objects;
create policy "huntgrid_student_docs_owner_or_admin_select"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'huntgrid-student-docs'
    and (
      (select auth.uid())::text = (storage.foldername(name))[1]
      or (select huntgrid_private.is_admin())
    )
  );

drop policy if exists "huntgrid_student_docs_owner_insert" on storage.objects;
create policy "huntgrid_student_docs_owner_insert"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'huntgrid-student-docs'
    and (select auth.uid())::text = (storage.foldername(name))[1]
  );

drop policy if exists "huntgrid_student_docs_owner_or_admin_delete" on storage.objects;
create policy "huntgrid_student_docs_owner_or_admin_delete"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'huntgrid-student-docs'
    and (
      (select auth.uid())::text = (storage.foldername(name))[1]
      or (select huntgrid_private.is_admin())
    )
  );

-- 8. Employer Profiles, Vacancies, Bulk Batches, Promotions & Applications
create table if not exists public.huntgrid_employer_profiles (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null unique references auth.users(id) on delete cascade,
  company_name text not null,
  slug text not null unique,
  description text not null default '',
  website text not null default '',
  industry text not null default '',
  country_code text not null default 'ZA',
  location text not null default '',
  logo_url text not null default '',
  contact_email text not null,
  verification_status text not null default 'unverified'
    check (verification_status in ('unverified', 'pending_review', 'verified', 'rejected')),
  verification_evidence_notes text not null default '',
  verified_by uuid references auth.users(id) on delete set null,
  verified_at timestamptz,
  monthly_posting_quota integer not null default 25 check (monthly_posting_quota >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_employers_verif_status
  on public.huntgrid_employer_profiles (verification_status);
create index if not exists idx_huntgrid_employers_verified_by
  on public.huntgrid_employer_profiles (verified_by);

alter table public.huntgrid_employer_profiles enable row level security;

drop policy if exists "huntgrid_employers_public_read" on public.huntgrid_employer_profiles;
create policy "huntgrid_employers_public_read"
  on public.huntgrid_employer_profiles
  for select
  to anon, authenticated
  using (true);

revoke insert, update, delete on public.huntgrid_employer_profiles from anon, authenticated;

create table if not exists public.huntgrid_employer_bulk_batches (
  id uuid primary key default gen_random_uuid(),
  employer_id uuid not null references public.huntgrid_employer_profiles(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  total_rows integer not null default 0,
  accepted_rows integer not null default 0,
  duplicate_rows integer not null default 0,
  invalid_rows integer not null default 0,
  status text not null default 'pending_approval'
    check (status in ('pending_approval', 'approved', 'rejected')),
  errors_json jsonb not null default '[]'::jsonb,
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_bulk_batches_employer
  on public.huntgrid_employer_bulk_batches (employer_id, created_at desc);
create index if not exists idx_huntgrid_bulk_batches_owner
  on public.huntgrid_employer_bulk_batches (owner_user_id);

alter table public.huntgrid_employer_bulk_batches enable row level security;

drop policy if exists "huntgrid_bulk_batches_owner_or_admin" on public.huntgrid_employer_bulk_batches;
create policy "huntgrid_bulk_batches_owner_or_admin"
  on public.huntgrid_employer_bulk_batches
  for select
  to authenticated
  using ((select auth.uid()) = owner_user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_employer_bulk_batches from anon, authenticated;

create table if not exists public.huntgrid_employer_vacancies (
  id uuid primary key default gen_random_uuid(),
  employer_id uuid not null references public.huntgrid_employer_profiles(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  category text not null default 'Job',
  country_code text not null default 'ZA',
  region text not null default '',
  city text not null default '',
  work_mode text not null default 'onsite',
  salary_min integer,
  salary_max integer,
  salary_currency text not null default 'ZAR',
  salary_interval text not null default 'monthly',
  description text not null,
  requirements_json jsonb not null default '[]'::jsonb,
  application_url text not null default '',
  status text not null default 'pending_approval'
    check (status in ('draft', 'pending_approval', 'published', 'rejected', 'expired', 'closed')),
  is_featured boolean not null default false,
  featured_until timestamptz,
  is_urgent boolean not null default false,
  urgent_until timestamptz,
  bulk_batch_id uuid references public.huntgrid_employer_bulk_batches(id) on delete set null,
  dedupe_fingerprint text not null,
  views_count integer not null default 0,
  apply_clicks_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_huntgrid_employer_vacancy_dedupe unique (employer_id, dedupe_fingerprint)
);

create index if not exists idx_huntgrid_vacancies_employer
  on public.huntgrid_employer_vacancies (employer_id, status);
create index if not exists idx_huntgrid_vacancies_owner
  on public.huntgrid_employer_vacancies (owner_user_id);
create index if not exists idx_huntgrid_vacancies_published_featured
  on public.huntgrid_employer_vacancies (status, is_featured desc, created_at desc);
create index if not exists idx_huntgrid_vacancies_bulk_batch
  on public.huntgrid_employer_vacancies (bulk_batch_id);

alter table public.huntgrid_employer_vacancies enable row level security;

drop policy if exists "huntgrid_vacancies_read_published_or_owner" on public.huntgrid_employer_vacancies;
create policy "huntgrid_vacancies_read_published_or_owner"
  on public.huntgrid_employer_vacancies
  for select
  to anon, authenticated
  using (
    status = 'published'
    or (select auth.uid()) = owner_user_id
    or (select huntgrid_private.is_admin())
  );

revoke insert, update, delete on public.huntgrid_employer_vacancies from anon, authenticated;

create table if not exists public.huntgrid_employer_promotion_pricing (
  promotion_type text primary key,
  label text not null,
  duration_days integer not null check (duration_days > 0),
  price_zar_cents integer not null check (price_zar_cents >= 0),
  description text not null default '',
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.huntgrid_employer_promotion_pricing enable row level security;

drop policy if exists "huntgrid_promo_pricing_public_read" on public.huntgrid_employer_promotion_pricing;
create policy "huntgrid_promo_pricing_public_read"
  on public.huntgrid_employer_promotion_pricing
  for select
  to anon, authenticated
  using (active = true or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_employer_promotion_pricing from anon, authenticated;

insert into public.huntgrid_employer_promotion_pricing (
  promotion_type, label, duration_days, price_zar_cents, description
)
values
  ('featured_7d', 'Featured Listing (7 Days)', 7, 29900,
   'Clearly labelled Sponsored placement at the top of relevant results for 7 days.'),
  ('featured_30d', 'Featured Listing (30 Days)', 30, 89900,
   'Clearly labelled Sponsored placement for 30 days on verified vacancies.'),
  ('urgent_7d', 'Urgent Recruitment Boost (7 Days)', 7, 19900,
   'Clearly labelled Urgent Recruitment badge and priority placement for 7 days.'),
  ('urgent_14d', 'Urgent Recruitment Boost (14 Days)', 14, 34900,
   'Clearly labelled Urgent Recruitment badge and priority placement for 14 days.')
on conflict (promotion_type) do nothing;

-- 9. Payment Transactions & Idempotent Webhook Events
create table if not exists public.huntgrid_payment_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reference text not null unique,
  provider text not null default 'paystack',
  purpose text not null
    check (purpose in ('subscription_plus', 'subscription_student', 'employer_promotion')),
  amount_zar_cents integer not null check (amount_zar_cents >= 0),
  currency text not null default 'ZAR',
  status text not null default 'initialized'
    check (status in ('initialized', 'pending', 'succeeded', 'failed', 'refunded')),
  paystack_transaction_id text,
  receipt_number text,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_payments_user_created
  on public.huntgrid_payment_transactions (user_id, created_at desc);
create index if not exists idx_huntgrid_payments_status
  on public.huntgrid_payment_transactions (status, created_at desc);

alter table public.huntgrid_payment_transactions enable row level security;

drop policy if exists "huntgrid_payments_read_own_or_admin" on public.huntgrid_payment_transactions;
create policy "huntgrid_payments_read_own_or_admin"
  on public.huntgrid_payment_transactions
  for select
  to authenticated
  using ((select auth.uid()) = user_id or (select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_payment_transactions from anon, authenticated;

create table if not exists public.huntgrid_webhook_events (
  id bigserial primary key,
  provider text not null default 'paystack',
  event_id text not null unique,
  event_type text not null,
  payload_hash text not null,
  signature_verified boolean not null default false,
  status text not null default 'processed' check (status in ('processed', 'ignored', 'failed')),
  error_message text,
  processed_at timestamptz not null default now()
);

alter table public.huntgrid_webhook_events enable row level security;

drop policy if exists "huntgrid_webhooks_admin_read" on public.huntgrid_webhook_events;
create policy "huntgrid_webhooks_admin_read"
  on public.huntgrid_webhook_events
  for select
  to authenticated
  using ((select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_webhook_events from anon, authenticated;

create table if not exists public.huntgrid_employer_promotions (
  id uuid primary key default gen_random_uuid(),
  employer_id uuid not null references public.huntgrid_employer_profiles(id) on delete cascade,
  vacancy_id uuid not null references public.huntgrid_employer_vacancies(id) on delete cascade,
  promotion_type text not null references public.huntgrid_employer_promotion_pricing(promotion_type),
  duration_days integer not null check (duration_days > 0),
  amount_zar_cents integer not null check (amount_zar_cents >= 0),
  status text not null default 'pending_payment'
    check (status in ('pending_payment', 'active', 'expired', 'refunded', 'canceled')),
  payment_transaction_id uuid references public.huntgrid_payment_transactions(id) on delete set null,
  starts_at timestamptz,
  ends_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_emp_promos_employer
  on public.huntgrid_employer_promotions (employer_id, status);
create index if not exists idx_huntgrid_emp_promos_vacancy
  on public.huntgrid_employer_promotions (vacancy_id);
create index if not exists idx_huntgrid_emp_promos_payment
  on public.huntgrid_employer_promotions (payment_transaction_id);

alter table public.huntgrid_employer_promotions enable row level security;

drop policy if exists "huntgrid_emp_promos_owner_or_admin" on public.huntgrid_employer_promotions;
create policy "huntgrid_emp_promos_owner_or_admin"
  on public.huntgrid_employer_promotions
  for select
  to authenticated
  using (
    exists (
      select 1 from public.huntgrid_employer_profiles ep
      where ep.id = employer_id and ep.owner_user_id = (select auth.uid())
    )
    or (select huntgrid_private.is_admin())
  );

revoke insert, update, delete on public.huntgrid_employer_promotions from anon, authenticated;

create table if not exists public.huntgrid_employer_applications (
  id uuid primary key default gen_random_uuid(),
  vacancy_id uuid not null references public.huntgrid_employer_vacancies(id) on delete cascade,
  employer_id uuid not null references public.huntgrid_employer_profiles(id) on delete cascade,
  applicant_user_id uuid not null references auth.users(id) on delete cascade,
  applicant_name text not null,
  applicant_email text not null,
  cover_note text not null default '',
  cv_consent_granted boolean not null default false,
  profile_snapshot_json jsonb not null default '{}'::jsonb,
  status text not null default 'submitted'
    check (status in ('submitted', 'reviewing', 'shortlisted', 'interview', 'offer', 'rejected', 'withdrawn')),
  employer_notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_huntgrid_applicant_per_vacancy unique (vacancy_id, applicant_user_id)
);

create index if not exists idx_huntgrid_emp_apps_employer_status
  on public.huntgrid_employer_applications (employer_id, status, created_at desc);
create index if not exists idx_huntgrid_emp_apps_applicant
  on public.huntgrid_employer_applications (applicant_user_id);

alter table public.huntgrid_employer_applications enable row level security;

drop policy if exists "huntgrid_emp_apps_scoped_read" on public.huntgrid_employer_applications;
create policy "huntgrid_emp_apps_scoped_read"
  on public.huntgrid_employer_applications
  for select
  to authenticated
  using (
    applicant_user_id = (select auth.uid())
    or exists (
      select 1 from public.huntgrid_employer_profiles ep
      where ep.id = employer_id and ep.owner_user_id = (select auth.uid())
    )
    or (select huntgrid_private.is_admin())
  );

revoke insert, update, delete on public.huntgrid_employer_applications from anon, authenticated;

-- 10. Partnerships & Referral Tracking
create table if not exists public.huntgrid_partners (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null
    check (category in ('training', 'online_learning', 'certification', 'skills_assessment', 'cv_service', 'career_development', 'recruitment_agency')),
  description text not null default '',
  destination_url text not null,
  referral_code text not null unique,
  campaign_status text not null default 'active' check (campaign_status in ('active', 'paused', 'ended')),
  commission_type text not null default 'cpa_zar' check (commission_type in ('cpa_zar', 'percent', 'cpl_zar')),
  commission_value numeric(12, 2) not null default 0,
  disclosure_text text not null default 'Referral partner: HuntGrid may earn a commission if you sign up through this link. Ordinary job discovery remains free.',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.huntgrid_partners enable row level security;

drop policy if exists "huntgrid_partners_public_read" on public.huntgrid_partners;
create policy "huntgrid_partners_public_read"
  on public.huntgrid_partners
  for select
  to anon, authenticated
  using (
    (active = true and campaign_status = 'active')
    or (select huntgrid_private.is_admin())
  );

revoke insert, update, delete on public.huntgrid_partners from anon, authenticated;

create table if not exists public.huntgrid_referral_clicks (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.huntgrid_partners(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  referral_code text not null,
  referrer_path text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_ref_clicks_partner_created
  on public.huntgrid_referral_clicks (partner_id, created_at desc);
create index if not exists idx_huntgrid_ref_clicks_user
  on public.huntgrid_referral_clicks (user_id);

alter table public.huntgrid_referral_clicks enable row level security;

drop policy if exists "huntgrid_ref_clicks_admin_read" on public.huntgrid_referral_clicks;
create policy "huntgrid_ref_clicks_admin_read"
  on public.huntgrid_referral_clicks
  for select
  to authenticated
  using ((select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_referral_clicks from anon, authenticated;

create table if not exists public.huntgrid_referral_conversions (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.huntgrid_partners(id) on delete cascade,
  click_id uuid references public.huntgrid_referral_clicks(id) on delete set null,
  external_reference text not null unique,
  evidence_source text not null,
  commission_zar_cents integer not null default 0 check (commission_zar_cents >= 0),
  status text not null default 'confirmed' check (status in ('pending', 'confirmed', 'reversed')),
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_ref_conv_partner_created
  on public.huntgrid_referral_conversions (partner_id, created_at desc);
create index if not exists idx_huntgrid_ref_conv_click
  on public.huntgrid_referral_conversions (click_id);

alter table public.huntgrid_referral_conversions enable row level security;

drop policy if exists "huntgrid_ref_conv_admin_read" on public.huntgrid_referral_conversions;
create policy "huntgrid_ref_conv_admin_read"
  on public.huntgrid_referral_conversions
  for select
  to authenticated
  using ((select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_referral_conversions from anon, authenticated;

-- 11. Administrative Audit Logs
create table if not exists public.huntgrid_admin_audit_logs (
  id bigserial primary key,
  actor_user_id uuid references auth.users(id) on delete set null,
  action text not null,
  target_type text not null,
  target_id text not null,
  details_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_huntgrid_admin_audit_created
  on public.huntgrid_admin_audit_logs (created_at desc);
create index if not exists idx_huntgrid_admin_audit_actor
  on public.huntgrid_admin_audit_logs (actor_user_id);

alter table public.huntgrid_admin_audit_logs enable row level security;

drop policy if exists "huntgrid_admin_audit_admin_read" on public.huntgrid_admin_audit_logs;
create policy "huntgrid_admin_audit_admin_read"
  on public.huntgrid_admin_audit_logs
  for select
  to authenticated
  using ((select huntgrid_private.is_admin()));

revoke insert, update, delete on public.huntgrid_admin_audit_logs from anon, authenticated;
