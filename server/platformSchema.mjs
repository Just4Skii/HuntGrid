/**
 * HuntGrid Platform Monetization, Subscriptions, DeepSeek AI Metering,
 * Student Verification, Employer Revenue, Partnerships & Admin SQLite Schema
 *
 * Keeps exact conceptual parity with `supabase/migrations/004_platform_monetization_ai.sql`.
 */

export const DEFAULT_SUBSCRIPTION_PLANS = [
  {
    planCode: 'free',
    displayName: 'Free Plan',
    priceZarCents: 0,
    billingInterval: 'monthly',
    dailyChatLimit: 10,
    dailySearchLimit: 5,
    requiresStudentVerification: 0,
    description:
      'Unlimited manual job search, filters, CV tools, and 10 AI messages + 5 AI searches daily.',
  },
  {
    planCode: 'student',
    displayName: 'HuntGrid Student',
    priceZarCents: 2999,
    billingInterval: 'monthly',
    dailyChatLimit: 20,
    dailySearchLimit: 10,
    requiresStudentVerification: 1,
    description:
      'Discounted plan for verified students: 20 AI messages + 10 AI searches daily plus all free tools.',
  },
  {
    planCode: 'plus',
    displayName: 'HuntGrid Plus',
    priceZarCents: 4499,
    billingInterval: 'monthly',
    dailyChatLimit: 30,
    dailySearchLimit: 15,
    requiresStudentVerification: 0,
    description:
      'Higher daily AI allowances: 30 AI messages + 15 AI searches daily plus all free tools.',
  },
];

export const DEFAULT_PROMOTION_PRICING = [
  {
    promotionType: 'featured_7d',
    label: 'Featured Listing (7 Days)',
    durationDays: 7,
    priceZarCents: 29900,
    description:
      'Clearly labelled Sponsored placement at the top of relevant results for 7 days.',
  },
  {
    promotionType: 'featured_30d',
    label: 'Featured Listing (30 Days)',
    durationDays: 30,
    priceZarCents: 89900,
    description: 'Clearly labelled Sponsored placement for 30 days on verified vacancies.',
  },
  {
    promotionType: 'urgent_7d',
    label: 'Urgent Recruitment Boost (7 Days)',
    durationDays: 7,
    priceZarCents: 19900,
    description:
      'Clearly labelled Urgent Recruitment badge and priority placement for 7 days.',
  },
  {
    promotionType: 'urgent_14d',
    label: 'Urgent Recruitment Boost (14 Days)',
    durationDays: 14,
    priceZarCents: 34900,
    description:
      'Clearly labelled Urgent Recruitment badge and priority placement for 14 days.',
  },
];

export function initializePlatformSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'job_seeker' CHECK (role IN ('job_seeker', 'employer', 'admin')),
      suspended INTEGER NOT NULL DEFAULT 0,
      suspended_reason TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS subscription_plans (
      plan_code TEXT PRIMARY KEY CHECK (plan_code IN ('free', 'student', 'plus')),
      display_name TEXT NOT NULL,
      price_zar_cents INTEGER NOT NULL CHECK (price_zar_cents >= 0),
      billing_interval TEXT NOT NULL DEFAULT 'monthly',
      daily_chat_limit INTEGER NOT NULL CHECK (daily_chat_limit >= 0),
      daily_search_limit INTEGER NOT NULL CHECK (daily_search_limit >= 0),
      requires_student_verification INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      plan_code TEXT NOT NULL REFERENCES subscription_plans(plan_code),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'grace_period', 'canceled', 'expired')),
      current_period_start TEXT,
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      canceled_at TEXT,
      grace_until TEXT,
      paystack_customer_code TEXT,
      paystack_subscription_code TEXT,
      paystack_email_token TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_daily_usage (
      user_id TEXT NOT NULL,
      usage_date_za TEXT NOT NULL,
      chat_reserved INTEGER NOT NULL DEFAULT 0 CHECK (chat_reserved >= 0),
      chat_used INTEGER NOT NULL DEFAULT 0 CHECK (chat_used >= 0),
      search_reserved INTEGER NOT NULL DEFAULT 0 CHECK (search_reserved >= 0),
      search_used INTEGER NOT NULL DEFAULT 0 CHECK (search_used >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, usage_date_za)
    );

    CREATE TABLE IF NOT EXISTS ai_reservations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      usage_date_za TEXT NOT NULL,
      quota_type TEXT NOT NULL CHECK (quota_type IN ('chat', 'search')),
      status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'committed', 'released')),
      created_at TEXT NOT NULL,
      finalized_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ai_reservations_user_date
      ON ai_reservations (user_id, usage_date_za);

    CREATE TABLE IF NOT EXISTS ai_request_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      task_type TEXT NOT NULL,
      request_type TEXT NOT NULL CHECK (request_type IN ('chat', 'search', 'internal')),
      status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'rate_limited', 'blocked')),
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_zar REAL NOT NULL DEFAULT 0,
      provider_request_id TEXT,
      latency_ms INTEGER,
      error_code TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_request_logs_user_created
      ON ai_request_logs (user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ai_request_logs_created_status
      ON ai_request_logs (created_at, status);

    CREATE TABLE IF NOT EXISTS ai_platform_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ai_enabled INTEGER NOT NULL DEFAULT 1,
      default_provider TEXT NOT NULL DEFAULT 'deepseek',
      lightweight_model TEXT NOT NULL DEFAULT 'deepseek-chat',
      complex_model TEXT NOT NULL DEFAULT 'deepseek-chat',
      daily_spend_cap_zar REAL NOT NULL DEFAULT 500.0,
      monthly_spend_cap_zar REAL NOT NULL DEFAULT 10000.0,
      input_cost_per_1m_zar REAL NOT NULL DEFAULT 5.2,
      output_cost_per_1m_zar REAL NOT NULL DEFAULT 20.8,
      hosting_monthly_cost_zar REAL NOT NULL DEFAULT 0.0,
      database_monthly_cost_zar REAL NOT NULL DEFAULT 0.0,
      payment_fee_percent REAL NOT NULL DEFAULT 0.029,
      payment_fee_fixed_zar REAL NOT NULL DEFAULT 1.0,
      other_operating_monthly_cost_zar REAL NOT NULL DEFAULT 0.0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS student_verifications (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      institution_name TEXT NOT NULL,
      student_number_masked TEXT NOT NULL DEFAULT '',
      institution_email TEXT NOT NULL DEFAULT '',
      evidence_type TEXT NOT NULL CHECK (evidence_type IN ('student_card', 'registration_letter', 'enrollment_document', 'university_email', 'other_approved')),
      storage_path TEXT,
      file_name TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL DEFAULT '',
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('not_submitted', 'pending_review', 'approved', 'rejected', 'expired', 'requires_resubmission')),
      submitted_at TEXT NOT NULL,
      reviewed_by TEXT,
      reviewed_at TEXT,
      review_notes TEXT NOT NULL DEFAULT '',
      expires_at TEXT,
      document_deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS student_verification_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      verification_id TEXT NOT NULL REFERENCES student_verifications(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      previous_status TEXT,
      new_status TEXT NOT NULL,
      actor_user_id TEXT,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employer_profiles (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT UNIQUE NOT NULL,
      company_name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      industry TEXT NOT NULL DEFAULT '',
      country_code TEXT NOT NULL DEFAULT 'ZA',
      location TEXT NOT NULL DEFAULT '',
      logo_url TEXT NOT NULL DEFAULT '',
      contact_email TEXT NOT NULL,
      verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'pending_review', 'verified', 'rejected')),
      verification_evidence_notes TEXT NOT NULL DEFAULT '',
      verified_by TEXT,
      verified_at TEXT,
      monthly_posting_quota INTEGER NOT NULL DEFAULT 25,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employer_bulk_batches (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL REFERENCES employer_profiles(id) ON DELETE CASCADE,
      owner_user_id TEXT NOT NULL,
      total_rows INTEGER NOT NULL DEFAULT 0,
      accepted_rows INTEGER NOT NULL DEFAULT 0,
      duplicate_rows INTEGER NOT NULL DEFAULT 0,
      invalid_rows INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'approved', 'rejected')),
      errors_json TEXT NOT NULL DEFAULT '[]',
      reviewed_by TEXT,
      reviewed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employer_vacancies (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL REFERENCES employer_profiles(id) ON DELETE CASCADE,
      owner_user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Job',
      country_code TEXT NOT NULL DEFAULT 'ZA',
      region TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      work_mode TEXT NOT NULL DEFAULT 'onsite',
      salary_min INTEGER,
      salary_max INTEGER,
      salary_currency TEXT NOT NULL DEFAULT 'ZAR',
      salary_interval TEXT NOT NULL DEFAULT 'monthly',
      description TEXT NOT NULL,
      requirements_json TEXT NOT NULL DEFAULT '[]',
      application_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('draft', 'pending_approval', 'published', 'rejected', 'expired', 'closed')),
      is_featured INTEGER NOT NULL DEFAULT 0,
      featured_until TEXT,
      is_urgent INTEGER NOT NULL DEFAULT 0,
      urgent_until TEXT,
      bulk_batch_id TEXT REFERENCES employer_bulk_batches(id) ON DELETE SET NULL,
      dedupe_fingerprint TEXT NOT NULL,
      views_count INTEGER NOT NULL DEFAULT 0,
      apply_clicks_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (employer_id, dedupe_fingerprint)
    );

    CREATE TABLE IF NOT EXISTS employer_promotion_pricing (
      promotion_type TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      duration_days INTEGER NOT NULL CHECK (duration_days > 0),
      price_zar_cents INTEGER NOT NULL CHECK (price_zar_cents >= 0),
      description TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      reference TEXT UNIQUE NOT NULL,
      provider TEXT NOT NULL DEFAULT 'paystack',
      purpose TEXT NOT NULL CHECK (purpose IN ('subscription_plus', 'subscription_student', 'employer_promotion')),
      amount_zar_cents INTEGER NOT NULL CHECK (amount_zar_cents >= 0),
      currency TEXT NOT NULL DEFAULT 'ZAR',
      status TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'pending', 'succeeded', 'failed', 'refunded')),
      paystack_transaction_id TEXT,
      receipt_number TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL DEFAULT 'paystack',
      event_id TEXT UNIQUE NOT NULL,
      event_type TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      signature_verified INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'processed' CHECK (status IN ('processed', 'ignored', 'failed')),
      error_message TEXT,
      processed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employer_promotions (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL REFERENCES employer_profiles(id) ON DELETE CASCADE,
      vacancy_id TEXT NOT NULL REFERENCES employer_vacancies(id) ON DELETE CASCADE,
      promotion_type TEXT NOT NULL REFERENCES employer_promotion_pricing(promotion_type),
      duration_days INTEGER NOT NULL CHECK (duration_days > 0),
      amount_zar_cents INTEGER NOT NULL CHECK (amount_zar_cents >= 0),
      status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment', 'active', 'expired', 'refunded', 'canceled')),
      payment_transaction_id TEXT REFERENCES payment_transactions(id) ON DELETE SET NULL,
      starts_at TEXT,
      ends_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employer_applications (
      id TEXT PRIMARY KEY,
      vacancy_id TEXT NOT NULL REFERENCES employer_vacancies(id) ON DELETE CASCADE,
      employer_id TEXT NOT NULL REFERENCES employer_profiles(id) ON DELETE CASCADE,
      applicant_user_id TEXT NOT NULL,
      applicant_name TEXT NOT NULL,
      applicant_email TEXT NOT NULL,
      cover_note TEXT NOT NULL DEFAULT '',
      cv_consent_granted INTEGER NOT NULL DEFAULT 0,
      profile_snapshot_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'reviewing', 'shortlisted', 'interview', 'offer', 'rejected', 'withdrawn')),
      employer_notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (vacancy_id, applicant_user_id)
    );

    CREATE TABLE IF NOT EXISTS partners (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('training', 'online_learning', 'certification', 'skills_assessment', 'cv_service', 'career_development', 'recruitment_agency')),
      description TEXT NOT NULL DEFAULT '',
      destination_url TEXT NOT NULL,
      referral_code TEXT UNIQUE NOT NULL,
      campaign_status TEXT NOT NULL DEFAULT 'active' CHECK (campaign_status IN ('active', 'paused', 'ended')),
      commission_type TEXT NOT NULL DEFAULT 'cpa_zar' CHECK (commission_type IN ('cpa_zar', 'percent', 'cpl_zar')),
      commission_value REAL NOT NULL DEFAULT 0,
      disclosure_text TEXT NOT NULL DEFAULT 'Referral partner: HuntGrid may earn a commission if you sign up through this link. Ordinary job discovery remains free.',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS referral_clicks (
      id TEXT PRIMARY KEY,
      partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      user_id TEXT,
      referral_code TEXT NOT NULL,
      referrer_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS referral_conversions (
      id TEXT PRIMARY KEY,
      partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      click_id TEXT REFERENCES referral_clicks(id) ON DELETE SET NULL,
      external_reference TEXT UNIQUE NOT NULL,
      evidence_source TEXT NOT NULL,
      commission_zar_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'reversed')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id TEXT,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();
  const insertPlan = db.prepare(`
    INSERT OR IGNORE INTO subscription_plans (
      plan_code, display_name, price_zar_cents, billing_interval,
      daily_chat_limit, daily_search_limit, requires_student_verification,
      description, active, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `);
  for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
    insertPlan.run(
      plan.planCode,
      plan.displayName,
      plan.priceZarCents,
      plan.billingInterval,
      plan.dailyChatLimit,
      plan.dailySearchLimit,
      plan.requiresStudentVerification,
      plan.description,
      now
    );
  }

  const insertPromo = db.prepare(`
    INSERT OR IGNORE INTO employer_promotion_pricing (
      promotion_type, label, duration_days, price_zar_cents, description, active, updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?)
  `);
  for (const promo of DEFAULT_PROMOTION_PRICING) {
    insertPromo.run(
      promo.promotionType,
      promo.label,
      promo.durationDays,
      promo.priceZarCents,
      promo.description,
      now
    );
  }

  db.prepare(`
    INSERT OR IGNORE INTO ai_platform_settings (id, updated_at) VALUES (1, ?)
  `).run(now);
}
