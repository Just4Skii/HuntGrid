import crypto from 'node:crypto';

export const DEFAULT_TIMEZONE = 'Africa/Johannesburg';

/**
 * Returns YYYY-MM-DD in Africa/Johannesburg (SAST, UTC+2, no DST).
 */
export function getJohannesburgDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/**
 * Returns the ISO timestamp of the next midnight in Africa/Johannesburg (UTC+2).
 */
export function getNextJohannesburgMidnightIso(now = new Date()) {
  const dateKey = getJohannesburgDateKey(now);
  const [y, m, d] = dateKey.split('-').map(Number);
  // South Africa Standard Time is fixed UTC+02:00 year-round (no DST)
  const nextMidnightUtcMs = Date.UTC(y, m - 1, d + 1, 0, 0, 0) - 2 * 60 * 60 * 1000;
  return new Date(nextMidnightUtcMs).toISOString();
}

export function getUserRoleRecord(db, userId, email = '') {
  if (!userId) {
    return { role: 'job_seeker', suspended: false, suspendedReason: '' };
  }
  const row = db
    .prepare(`SELECT role, suspended, suspended_reason FROM user_roles WHERE user_id = ?`)
    .get(userId);
  if (row) {
    return {
      role: row.role,
      suspended: row.suspended === 1,
      suspendedReason: row.suspended_reason || '',
    };
  }
  const adminEmails = String(process.env.HUNTGRID_ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (email && adminEmails.includes(String(email).trim().toLowerCase())) {
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO user_roles (user_id, role, suspended, suspended_reason, updated_at)
      VALUES (?, 'admin', 0, '', ?)
    `).run(userId, nowIso);
    return { role: 'admin', suspended: false, suspendedReason: '' };
  }
  return { role: 'job_seeker', suspended: false, suspendedReason: '' };
}

export function setUserRoleRecord(db, userId, role, suspended = false, suspendedReason = '') {
  const validRoles = new Set(['job_seeker', 'employer', 'admin']);
  if (!validRoles.has(role)) {
    throw new Error(`Invalid role: ${role}`);
  }
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO user_roles (user_id, role, suspended, suspended_reason, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      role = excluded.role,
      suspended = excluded.suspended,
      suspended_reason = excluded.suspended_reason,
      updated_at = excluded.updated_at
  `).run(userId, role, suspended ? 1 : 0, String(suspendedReason ?? ''), nowIso);
}

export function getStudentEligibility(db, userId, now = new Date()) {
  if (!userId) {
    return { eligible: false, status: 'not_submitted', expiresAt: null };
  }
  const row = db
    .prepare(`SELECT status, expires_at FROM student_verifications WHERE user_id = ?`)
    .get(userId);
  if (!row) {
    return { eligible: false, status: 'not_submitted', expiresAt: null };
  }
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  if (row.status === 'approved' && row.expires_at && Date.parse(row.expires_at) <= nowMs) {
    const nowIso = new Date(nowMs).toISOString();
    db.prepare(`
      UPDATE student_verifications
      SET status = 'expired', updated_at = ?
      WHERE user_id = ? AND status = 'approved'
    `).run(nowIso, userId);
    return { eligible: false, status: 'expired', expiresAt: row.expires_at };
  }
  return {
    eligible: row.status === 'approved',
    status: row.status,
    expiresAt: row.expires_at ?? null,
  };
}

function getPlanRow(db, planCode) {
  return (
    db
      .prepare(
        `SELECT plan_code, display_name, price_zar_cents, billing_interval,
                daily_chat_limit, daily_search_limit, requires_student_verification, description
         FROM subscription_plans WHERE plan_code = ?`
      )
      .get(planCode) ??
    db
      .prepare(
        `SELECT plan_code, display_name, price_zar_cents, billing_interval,
                daily_chat_limit, daily_search_limit, requires_student_verification, description
         FROM subscription_plans WHERE plan_code = 'free'`
      )
      .get()
  );
}

/**
 * Resolves the authoritative server-side subscription & daily AI entitlements for a user.
 * Automatically downgrades expired or past-period cancelled subscriptions to Free.
 */
export function resolveUserEntitlements(db, userId, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const usageDateZa = getJohannesburgDateKey(nowDate);
  const resetsAtIso = getNextJohannesburgMidnightIso(nowDate);
  const studentEligibility = getStudentEligibility(db, userId, nowDate);

  const sub = userId
    ? db
        .prepare(
          `SELECT id, plan_code, status, current_period_start, current_period_end,
                  cancel_at_period_end, canceled_at, grace_until,
                  paystack_customer_code, paystack_subscription_code
           FROM user_subscriptions WHERE user_id = ?`
        )
        .get(userId)
    : null;

  let effectivePlanCode = 'free';
  let subscriptionStatus = 'active';
  let currentPeriodStart = null;
  let currentPeriodEnd = null;
  let cancelAtPeriodEnd = false;
  let graceUntil = null;

  if (sub) {
    currentPeriodStart = sub.current_period_start ?? null;
    currentPeriodEnd = sub.current_period_end ?? null;
    cancelAtPeriodEnd = sub.cancel_at_period_end === 1;
    graceUntil = sub.grace_until ?? null;
    subscriptionStatus = sub.status;

    const periodEndMs = currentPeriodEnd ? Date.parse(currentPeriodEnd) : null;
    const graceEndMs = graceUntil ? Date.parse(graceUntil) : null;

    if (sub.plan_code !== 'free') {
      if (sub.status === 'active') {
        if (periodEndMs !== null && periodEndMs <= nowMs) {
          db.prepare(
            `UPDATE user_subscriptions SET status = 'expired', updated_at = ? WHERE user_id = ?`
          ).run(nowIso, userId);
          subscriptionStatus = 'expired';
          effectivePlanCode = 'free';
        } else {
          effectivePlanCode = sub.plan_code;
        }
      } else if (sub.status === 'canceled') {
        // Cancelled subscriptions preserve paid access until current_period_end
        if (periodEndMs !== null && periodEndMs > nowMs) {
          effectivePlanCode = sub.plan_code;
        } else {
          db.prepare(
            `UPDATE user_subscriptions SET status = 'expired', updated_at = ? WHERE user_id = ?`
          ).run(nowIso, userId);
          subscriptionStatus = 'expired';
          effectivePlanCode = 'free';
        }
      } else if (sub.status === 'grace_period') {
        if (graceEndMs !== null && graceEndMs > nowMs) {
          effectivePlanCode = sub.plan_code;
        } else {
          db.prepare(
            `UPDATE user_subscriptions SET status = 'expired', updated_at = ? WHERE user_id = ?`
          ).run(nowIso, userId);
          subscriptionStatus = 'expired';
          effectivePlanCode = 'free';
        }
      } else {
        effectivePlanCode = 'free';
      }
    }
  }

  // Enforce student verification requirement on student plan
  if (effectivePlanCode === 'student' && !studentEligibility.eligible) {
    effectivePlanCode = 'free';
  }

  const plan = getPlanRow(db, effectivePlanCode);
  const usageRow = userId
    ? db
        .prepare(
          `SELECT chat_reserved, chat_used, search_reserved, search_used
           FROM ai_daily_usage WHERE user_id = ? AND usage_date_za = ?`
        )
        .get(userId, usageDateZa)
    : null;

  const chatReserved = usageRow?.chat_reserved ?? 0;
  const chatUsed = usageRow?.chat_used ?? 0;
  const searchReserved = usageRow?.search_reserved ?? 0;
  const searchUsed = usageRow?.search_used ?? 0;

  return {
    planCode: plan.plan_code,
    displayName: plan.display_name,
    priceZarCents: plan.price_zar_cents,
    billingInterval: plan.billing_interval,
    subscriptionStatus,
    currentPeriodStart,
    currentPeriodEnd,
    cancelAtPeriodEnd,
    graceUntil,
    studentVerificationStatus: studentEligibility.status,
    studentVerificationExpiresAt: studentEligibility.expiresAt,
    timezone: DEFAULT_TIMEZONE,
    usageDateZa,
    resetsAtIso,
    chat: {
      dailyLimit: plan.daily_chat_limit,
      monthlyEquivalent30d: plan.daily_chat_limit * 30,
      used: chatUsed,
      reserved: chatReserved,
      remaining: Math.max(0, plan.daily_chat_limit - chatUsed - chatReserved),
    },
    search: {
      dailyLimit: plan.daily_search_limit,
      monthlyEquivalent30d: plan.daily_search_limit * 30,
      used: searchUsed,
      reserved: searchReserved,
      remaining: Math.max(0, plan.daily_search_limit - searchUsed - searchReserved),
    },
  };
}

/**
 * Atomically reserves 1 daily allowance unit inside a BEGIN IMMEDIATE transaction.
 * Prevents concurrent parallel requests from exceeding daily limits.
 * Chat and Search allowances are completely independent.
 */
export function reserveDailyAllowance(db, userId, quotaType, now = new Date()) {
  if (!userId) {
    throw new Error('Authenticated userId is required for AI quota reservation.');
  }
  if (quotaType !== 'chat' && quotaType !== 'search') {
    throw new Error(`Invalid quotaType: ${String(quotaType)}`);
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();
  const usageDateZa = getJohannesburgDateKey(nowDate);

  db.exec('BEGIN IMMEDIATE');
  try {
    const entitlements = resolveUserEntitlements(db, userId, nowDate);
    const limit =
      quotaType === 'chat' ? entitlements.chat.dailyLimit : entitlements.search.dailyLimit;

    db.prepare(`
      INSERT OR IGNORE INTO ai_daily_usage (
        user_id, usage_date_za, chat_reserved, chat_used, search_reserved, search_used, updated_at
      ) VALUES (?, ?, 0, 0, 0, 0, ?)
    `).run(userId, usageDateZa, nowIso);

    const row = db
      .prepare(
        `SELECT chat_reserved, chat_used, search_reserved, search_used
         FROM ai_daily_usage WHERE user_id = ? AND usage_date_za = ?`
      )
      .get(userId, usageDateZa);

    const currentConsumed =
      quotaType === 'chat'
        ? row.chat_used + row.chat_reserved
        : row.search_used + row.search_reserved;

    if (currentConsumed >= limit) {
      db.exec('COMMIT');
      const fresh = resolveUserEntitlements(db, userId, nowDate);
      return {
        allowed: false,
        code: 'QUOTA_EXCEEDED',
        quotaType,
        reservationId: null,
        message:
          quotaType === 'chat'
            ? `You have used all ${limit} daily AI assistant messages for today. Ordinary job search remains unlimited, and your allowance resets at midnight SAST.`
            : `You have used all ${limit} daily AI job searches for today. Ordinary manual search and filters remain unlimited, and your allowance resets at midnight SAST.`,
        entitlements: fresh,
      };
    }

    const reservationId = `res_${crypto.randomUUID()}`;
    if (quotaType === 'chat') {
      db.prepare(`
        UPDATE ai_daily_usage
        SET chat_reserved = chat_reserved + 1, updated_at = ?
        WHERE user_id = ? AND usage_date_za = ?
      `).run(nowIso, userId, usageDateZa);
    } else {
      db.prepare(`
        UPDATE ai_daily_usage
        SET search_reserved = search_reserved + 1, updated_at = ?
        WHERE user_id = ? AND usage_date_za = ?
      `).run(nowIso, userId, usageDateZa);
    }

    db.prepare(`
      INSERT INTO ai_reservations (id, user_id, usage_date_za, quota_type, status, created_at)
      VALUES (?, ?, ?, ?, 'reserved', ?)
    `).run(reservationId, userId, usageDateZa, quotaType, nowIso);

    db.exec('COMMIT');
    return {
      allowed: true,
      code: 'RESERVED',
      quotaType,
      reservationId,
      entitlements: resolveUserEntitlements(db, userId, nowDate),
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }
}

/**
 * Finalizes a reserved allowance as consumed (called ONLY after a successful AI response).
 */
export function commitDailyAllowance(db, reservationId, now = new Date()) {
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const resRow = db
      .prepare(
        `SELECT id, user_id, usage_date_za, quota_type, status FROM ai_reservations WHERE id = ?`
      )
      .get(reservationId);
    if (!resRow || resRow.status !== 'reserved') {
      db.exec('COMMIT');
      return false;
    }

    db.prepare(
      `UPDATE ai_reservations SET status = 'committed', finalized_at = ? WHERE id = ?`
    ).run(nowIso, reservationId);

    if (resRow.quota_type === 'chat') {
      db.prepare(`
        UPDATE ai_daily_usage
        SET chat_reserved = MAX(0, chat_reserved - 1),
            chat_used = chat_used + 1,
            updated_at = ?
        WHERE user_id = ? AND usage_date_za = ?
      `).run(nowIso, resRow.user_id, resRow.usage_date_za);
    } else {
      db.prepare(`
        UPDATE ai_daily_usage
        SET search_reserved = MAX(0, search_reserved - 1),
            search_used = search_used + 1,
            updated_at = ?
        WHERE user_id = ? AND usage_date_za = ?
      `).run(nowIso, resRow.user_id, resRow.usage_date_za);
    }

    db.exec('COMMIT');
    return true;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore
    }
    throw err;
  }
}

/**
 * Releases a reserved allowance without charging the user (called on provider/system failure).
 */
export function releaseDailyAllowance(db, reservationId, now = new Date()) {
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const resRow = db
      .prepare(
        `SELECT id, user_id, usage_date_za, quota_type, status FROM ai_reservations WHERE id = ?`
      )
      .get(reservationId);
    if (!resRow || resRow.status !== 'reserved') {
      db.exec('COMMIT');
      return false;
    }

    db.prepare(
      `UPDATE ai_reservations SET status = 'released', finalized_at = ? WHERE id = ?`
    ).run(nowIso, reservationId);

    if (resRow.quota_type === 'chat') {
      db.prepare(`
        UPDATE ai_daily_usage
        SET chat_reserved = MAX(0, chat_reserved - 1),
            updated_at = ?
        WHERE user_id = ? AND usage_date_za = ?
      `).run(nowIso, resRow.user_id, resRow.usage_date_za);
    } else {
      db.prepare(`
        UPDATE ai_daily_usage
        SET search_reserved = MAX(0, search_reserved - 1),
            updated_at = ?
        WHERE user_id = ? AND usage_date_za = ?
      `).run(nowIso, resRow.user_id, resRow.usage_date_za);
    }

    db.exec('COMMIT');
    return true;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore
    }
    throw err;
  }
}
