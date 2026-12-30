import { getJohannesburgDateKey, setUserRoleRecord } from './quotaService.mjs';

export function createAdminService(store) {
  const { db } = store;

  function logAudit(actorUserId, action, targetType, targetId, details = {}, now = new Date()) {
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    db.prepare(`
      INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(actorUserId ?? null, action, targetType, String(targetId), JSON.stringify(details), nowIso);
  }

  function getAnalytics(now = new Date()) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = nowDate.getTime();
    const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
    const monthAgoIso = new Date(nowMs - 30 * 86_400_000).toISOString();
    const todayZa = getJohannesburgDateKey(nowDate);
    const monthStartIso = `${todayZa.slice(0, 7)}-01T00:00:00.000Z`;

    // 1. User & Subscription Analytics
    const totalUsers = Number(db.prepare(`SELECT COUNT(*) AS c FROM users`).get()?.c ?? 0);
    const dauAi = Number(
      db
        .prepare(`SELECT COUNT(DISTINCT user_id) AS c FROM ai_request_logs WHERE created_at >= ?`)
        .get(dayAgoIso)?.c ?? 0
    );
    const dauSessions = Number(
      db
        .prepare(`SELECT COUNT(DISTINCT user_id) AS c FROM sessions WHERE created_at >= ?`)
        .get(dayAgoIso)?.c ?? 0
    );
    const dailyActiveUsers = Math.max(dauAi, dauSessions);

    const mauAi = Number(
      db
        .prepare(`SELECT COUNT(DISTINCT user_id) AS c FROM ai_request_logs WHERE created_at >= ?`)
        .get(monthAgoIso)?.c ?? 0
    );
    const mauSessions = Number(
      db
        .prepare(`SELECT COUNT(DISTINCT user_id) AS c FROM sessions WHERE created_at >= ?`)
        .get(monthAgoIso)?.c ?? 0
    );
    const monthlyActiveUsers = Math.max(mauAi, mauSessions);

    const plusSubscribers = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM user_subscriptions WHERE plan_code = 'plus' AND status IN ('active', 'grace_period')`
        )
        .get()?.c ?? 0
    );
    const studentSubscribers = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM user_subscriptions WHERE plan_code = 'student' AND status IN ('active', 'grace_period')`
        )
        .get()?.c ?? 0
    );
    const payingSubscribers = plusSubscribers + studentSubscribers;
    const freeUsers = Math.max(0, totalUsers - payingSubscribers);
    const canceledSubscriptions = Number(
      db
        .prepare(`SELECT COUNT(*) AS c FROM user_subscriptions WHERE status = 'canceled' OR cancel_at_period_end = 1`)
        .get()?.c ?? 0
    );

    const plans = db.prepare(`SELECT plan_code, price_zar_cents FROM subscription_plans`).all();
    const priceMap = Object.fromEntries(plans.map((p) => [p.plan_code, p.price_zar_cents]));
    const mrrZarCents =
      plusSubscribers * (priceMap.plus ?? 4499) +
      studentSubscribers * (priceMap.student ?? 2999);

    // 2. Revenue & Payments Analytics
    const txByPurpose = db
      .prepare(`
        SELECT purpose, status, COUNT(*) AS cnt, COALESCE(SUM(amount_zar_cents), 0) AS sum_cents
        FROM payment_transactions
        GROUP BY purpose, status
      `)
      .all();

    let subscriptionRevenueCents = 0;
    let employerRevenueCents = 0;
    let refundedCents = 0;
    let succeededCount = 0;
    let failedCount = 0;

    for (const row of txByPurpose) {
      if (row.status === 'succeeded') {
        succeededCount += Number(row.cnt);
        if (row.purpose === 'subscription_plus' || row.purpose === 'subscription_student') {
          subscriptionRevenueCents += Number(row.sum_cents);
        } else if (row.purpose === 'employer_promotion') {
          employerRevenueCents += Number(row.sum_cents);
        }
      } else if (row.status === 'refunded') {
        refundedCents += Number(row.sum_cents);
      } else if (row.status === 'failed') {
        failedCount += Number(row.cnt);
      }
    }

    const featuredRevenueCents = Number(
      db
        .prepare(`
          SELECT COALESCE(SUM(amount_zar_cents), 0) AS s
          FROM employer_promotions
          WHERE promotion_type LIKE 'featured%' AND status IN ('active', 'expired')
        `)
        .get()?.s ?? 0
    );
    const urgentRevenueCents = Number(
      db
        .prepare(`
          SELECT COALESCE(SUM(amount_zar_cents), 0) AS s
          FROM employer_promotions
          WHERE promotion_type LIKE 'urgent%' AND status IN ('active', 'expired')
        `)
        .get()?.s ?? 0
    );
    const referralCommissionCents = Number(
      db
        .prepare(`
          SELECT COALESCE(SUM(commission_zar_cents), 0) AS s
          FROM referral_conversions WHERE status = 'confirmed'
        `)
        .get()?.s ?? 0
    );

    const grossRevenueCents =
      subscriptionRevenueCents + employerRevenueCents + referralCommissionCents;
    const netRevenueAfterRefundsCents = Math.max(0, grossRevenueCents - refundedCents);

    // 3. AI Analytics & Unit Economics
    const aiTotals = db
      .prepare(`
        SELECT
          COUNT(*) AS total_requests,
          COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
          COALESCE(SUM(estimated_cost_zar), 0) AS total_cost_zar,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_requests,
          SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END) AS rate_limit_events
        FROM ai_request_logs
      `)
      .get();

    const aiMonth = db
      .prepare(`
        SELECT COALESCE(SUM(estimated_cost_zar), 0) AS month_cost_zar, COUNT(*) AS month_requests
        FROM ai_request_logs WHERE created_at >= ?
      `)
      .get(monthStartIso);

    const aiDay = db
      .prepare(`
        SELECT COALESCE(SUM(estimated_cost_zar), 0) AS day_cost_zar, COUNT(*) AS day_requests
        FROM ai_request_logs WHERE created_at >= ?
      `)
      .get(`${todayZa}T00:00:00.000Z`);

    const byTaskType = db
      .prepare(`
        SELECT task_type, COUNT(*) AS requests,
               COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
               COALESCE(SUM(estimated_cost_zar), 0) AS cost_zar
        FROM ai_request_logs
        GROUP BY task_type
        ORDER BY cost_zar DESC
      `)
      .all();

    const aiCostForSubscribers = Number(
      db
        .prepare(`
          SELECT COALESCE(SUM(l.estimated_cost_zar), 0) AS cost
          FROM ai_request_logs l
          JOIN user_subscriptions s ON s.user_id = l.user_id
          WHERE s.plan_code IN ('plus', 'student') AND s.status IN ('active', 'grace_period')
        `)
        .get()?.cost ?? 0
    );
    const totalAiSpendZar = Number(aiTotals?.total_cost_zar ?? 0);
    const aiCostForFreeUsers = Math.max(0, totalAiSpendZar - aiCostForSubscribers);

    const settings = db.prepare(`SELECT * FROM ai_platform_settings WHERE id = 1`).get();
    const paymentFeesZar = Number(
      (
        (grossRevenueCents / 100) * Number(settings?.payment_fee_percent ?? 0.029) +
        succeededCount * Number(settings?.payment_fee_fixed_zar ?? 1.0)
      ).toFixed(2)
    );
    const hostingMonthlyZar = Number(settings?.hosting_monthly_cost_zar ?? 0);
    const databaseMonthlyZar = Number(settings?.database_monthly_cost_zar ?? 0);
    const otherOperatingMonthlyZar = Number(settings?.other_operating_monthly_cost_zar ?? 0);
    const totalOperatingCostsZar = Number(
      (
        totalAiSpendZar +
        paymentFeesZar +
        hostingMonthlyZar +
        databaseMonthlyZar +
        otherOperatingMonthlyZar
      ).toFixed(2)
    );

    const grossRevenueZar = Number((grossRevenueCents / 100).toFixed(2));
    const refundsZar = Number((refundedCents / 100).toFixed(2));
    const estimatedContributionZar = Number(
      (grossRevenueZar - refundsZar - totalOperatingCostsZar).toFixed(2)
    );

    // 4. Employer Analytics
    const registeredEmployers = Number(
      db.prepare(`SELECT COUNT(*) AS c FROM employer_profiles`).get()?.c ?? 0
    );
    const verifiedEmployers = Number(
      db
        .prepare(`SELECT COUNT(*) AS c FROM employer_profiles WHERE verification_status = 'verified'`)
        .get()?.c ?? 0
    );
    const pendingEmployerVerifications = Number(
      db
        .prepare(`SELECT COUNT(*) AS c FROM employer_profiles WHERE verification_status = 'pending_review'`)
        .get()?.c ?? 0
    );
    const totalVacancies = Number(
      db.prepare(`SELECT COUNT(*) AS c FROM employer_vacancies`).get()?.c ?? 0
    );
    const activePromotions = Number(
      db.prepare(`SELECT COUNT(*) AS c FROM employer_promotions WHERE status = 'active'`).get()?.c ?? 0
    );
    const totalApplicants = Number(
      db.prepare(`SELECT COUNT(*) AS c FROM employer_applications`).get()?.c ?? 0
    );
    const pendingStudentVerifications = Number(
      db
        .prepare(`SELECT COUNT(*) AS c FROM student_verifications WHERE status = 'pending_review'`)
        .get()?.c ?? 0
    );

    // 5. Alerts for abnormal AI spending or high failure rates
    const alerts = [];
    const dailySpendZar = Number(aiDay?.day_cost_zar ?? 0);
    const monthlySpendZar = Number(aiMonth?.month_cost_zar ?? 0);
    const dailyCapZar = Number(settings?.daily_spend_cap_zar ?? 500);
    const monthlyCapZar = Number(settings?.monthly_spend_cap_zar ?? 10000);

    if (dailySpendZar >= dailyCapZar * 0.8) {
      alerts.push({
        severity: dailySpendZar >= dailyCapZar ? 'critical' : 'warning',
        message: `Daily AI spend (R${dailySpendZar.toFixed(2)}) reached ${Math.round((dailySpendZar / dailyCapZar) * 100)}% of R${dailyCapZar.toFixed(2)} daily cap.`,
      });
    }
    if (monthlySpendZar >= monthlyCapZar * 0.8) {
      alerts.push({
        severity: monthlySpendZar >= monthlyCapZar ? 'critical' : 'warning',
        message: `Monthly AI spend (R${monthlySpendZar.toFixed(2)}) reached ${Math.round((monthlySpendZar / monthlyCapZar) * 100)}% of R${monthlyCapZar.toFixed(2)} monthly cap.`,
      });
    }
    const totalReqs = Number(aiTotals?.total_requests ?? 0);
    const failedReqs = Number(aiTotals?.failed_requests ?? 0);
    if (totalReqs >= 10 && failedReqs / totalReqs > 0.25) {
      alerts.push({
        severity: 'warning',
        message: `Elevated AI failure rate: ${failedReqs}/${totalReqs} requests failed.`,
      });
    }

    return {
      generatedAtIso: nowDate.toISOString(),
      currency: 'ZAR',
      users: {
        totalRegistered: totalUsers,
        dailyActiveUsers,
        monthlyActiveUsers,
        freeUsers,
        plusSubscribers,
        studentSubscribers,
        payingSubscribers,
        freeToPaidConversionRate:
          totalUsers > 0 ? Number(((payingSubscribers / totalUsers) * 100).toFixed(2)) : 0,
        studentShareOfPaidPercent:
          payingSubscribers > 0
            ? Number(((studentSubscribers / payingSubscribers) * 100).toFixed(2))
            : 0,
        cancellations: canceledSubscriptions,
        churnRatePercent:
          payingSubscribers + canceledSubscriptions > 0
            ? Number(
                (
                  (canceledSubscriptions / (payingSubscribers + canceledSubscriptions)) *
                  100
                ).toFixed(2)
              )
            : 0,
        pendingStudentVerifications,
      },
      revenue: {
        mrrZar: Number((mrrZarCents / 100).toFixed(2)),
        subscriptionRevenueZar: Number((subscriptionRevenueCents / 100).toFixed(2)),
        employerRevenueZar: Number((employerRevenueCents / 100).toFixed(2)),
        featuredListingRevenueZar: Number((featuredRevenueCents / 100).toFixed(2)),
        urgentPromotionRevenueZar: Number((urgentRevenueCents / 100).toFixed(2)),
        referralCommissionsZar: Number((referralCommissionCents / 100).toFixed(2)),
        refundsZar,
        grossRevenueZar,
        netRevenueAfterRefundsZar: Number((netRevenueAfterRefundsCents / 100).toFixed(2)),
        arpuPayingZar:
          payingSubscribers > 0
            ? Number((mrrZarCents / 100 / payingSubscribers).toFixed(2))
            : 0,
        paymentSuccessRatePercent:
          succeededCount + failedCount > 0
            ? Number(((succeededCount / (succeededCount + failedCount)) * 100).toFixed(2))
            : 100,
      },
      sustainability: {
        note: 'Gross revenue is NOT net profit. Contribution subtracts refunds, AI API usage, payment processing fees, hosting, database, and operating expenses.',
        grossRevenueZar,
        refundsZar,
        costs: {
          aiApiSpendZar: Number(totalAiSpendZar.toFixed(4)),
          paymentProcessingFeesZar: paymentFeesZar,
          hostingMonthlyZar,
          databaseMonthlyZar,
          otherOperatingMonthlyZar,
          totalOperatingCostsZar,
        },
        estimatedContributionZar,
      },
      ai: {
        aiEnabled: (settings?.ai_enabled ?? 1) === 1,
        totalRequests: totalReqs,
        totalInputTokens: Number(aiTotals?.total_input_tokens ?? 0),
        totalOutputTokens: Number(aiTotals?.total_output_tokens ?? 0),
        estimatedSpendZar: Number(totalAiSpendZar.toFixed(4)),
        dailySpendZar: Number(dailySpendZar.toFixed(4)),
        dailySpendCapZar: dailyCapZar,
        monthlySpendZar: Number(monthlySpendZar.toFixed(4)),
        monthlySpendCapZar: monthlyCapZar,
        costPerActiveUserZar:
          monthlyActiveUsers > 0
            ? Number((totalAiSpendZar / monthlyActiveUsers).toFixed(4))
            : 0,
        costPerSubscriberZar:
          payingSubscribers > 0
            ? Number((aiCostForSubscribers / payingSubscribers).toFixed(4))
            : 0,
        costPerFreeUserZar:
          freeUsers > 0 ? Number((aiCostForFreeUsers / freeUsers).toFixed(4)) : 0,
        failedRequests: failedReqs,
        rateLimitEvents: Number(aiTotals?.rate_limit_events ?? 0),
        byTaskType,
      },
      employers: {
        registeredEmployers,
        verifiedEmployers,
        pendingVerification: pendingEmployerVerifications,
        totalVacancies,
        activePromotions,
        totalApplicants,
      },
      alerts,
    };
  }

  function suspendUser({ adminUserId, targetUserId, suspended, reason = '', now = new Date() }) {
    const existing = db
      .prepare(`SELECT role FROM user_roles WHERE user_id = ?`)
      .get(targetUserId);
    const role = existing?.role ?? 'job_seeker';
    setUserRoleRecord(db, targetUserId, role, Boolean(suspended), reason);
    if (suspended) {
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(targetUserId);
    }
    logAudit(
      adminUserId,
      suspended ? 'suspend_user' : 'restore_user',
      'user',
      targetUserId,
      { reason },
      now
    );
    return { userId: targetUserId, role, suspended: Boolean(suspended), reason };
  }

  function updateSubscriptionPlan({
    adminUserId,
    planCode,
    priceZarCents,
    dailyChatLimit,
    dailySearchLimit,
    active = true,
    now = new Date(),
  }) {
    if (!['free', 'student', 'plus'].includes(planCode)) {
      const err = new Error('Invalid planCode.');
      err.statusCode = 400;
      throw err;
    }
    const existing = db
      .prepare(`SELECT * FROM subscription_plans WHERE plan_code = ?`)
      .get(planCode);
    if (!existing) {
      const err = new Error('Plan not found.');
      err.statusCode = 404;
      throw err;
    }
    const nextPrice =
      priceZarCents !== undefined ? Math.max(0, Math.round(Number(priceZarCents))) : existing.price_zar_cents;
    const nextChat =
      dailyChatLimit !== undefined ? Math.max(0, Math.round(Number(dailyChatLimit))) : existing.daily_chat_limit;
    const nextSearch =
      dailySearchLimit !== undefined
        ? Math.max(0, Math.round(Number(dailySearchLimit)))
        : existing.daily_search_limit;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    db.prepare(`
      UPDATE subscription_plans
      SET price_zar_cents = ?, daily_chat_limit = ?, daily_search_limit = ?, active = ?, updated_at = ?
      WHERE plan_code = ?
    `).run(nextPrice, nextChat, nextSearch, active ? 1 : 0, nowIso, planCode);

    logAudit(
      adminUserId,
      'update_subscription_plan',
      'subscription_plan',
      planCode,
      { priceZarCents: nextPrice, dailyChatLimit: nextChat, dailySearchLimit: nextSearch, active },
      now
    );
    return db.prepare(`SELECT * FROM subscription_plans WHERE plan_code = ?`).get(planCode);
  }

  function updatePromotionPricing({
    adminUserId,
    promotionType,
    label,
    durationDays,
    priceZarCents,
    description = '',
    active = true,
    now = new Date(),
  }) {
    const cleanType = String(promotionType ?? '').trim();
    if (!cleanType) {
      const err = new Error('promotionType is required.');
      err.statusCode = 400;
      throw err;
    }
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const safePrice = Math.max(0, Math.round(Number(priceZarCents ?? 0)));
    const safeDuration = Math.max(1, Math.round(Number(durationDays ?? 7)));

    db.prepare(`
      INSERT INTO employer_promotion_pricing (
        promotion_type, label, duration_days, price_zar_cents, description, active, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(promotion_type) DO UPDATE SET
        label = excluded.label,
        duration_days = excluded.duration_days,
        price_zar_cents = excluded.price_zar_cents,
        description = excluded.description,
        active = excluded.active,
        updated_at = excluded.updated_at
    `).run(
      cleanType,
      String(label ?? cleanType).trim(),
      safeDuration,
      safePrice,
      String(description ?? '').trim(),
      active ? 1 : 0,
      nowIso
    );

    logAudit(
      adminUserId,
      'update_promotion_pricing',
      'employer_promotion_pricing',
      cleanType,
      { durationDays: safeDuration, priceZarCents: safePrice, active },
      now
    );
    return db
      .prepare(`SELECT * FROM employer_promotion_pricing WHERE promotion_type = ?`)
      .get(cleanType);
  }

  function updatePlatformSettings({ adminUserId, patch, now = new Date() }) {
    const existing = db.prepare(`SELECT * FROM ai_platform_settings WHERE id = 1`).get();
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    const next = {
      ai_enabled:
        patch.aiEnabled !== undefined ? (patch.aiEnabled ? 1 : 0) : existing.ai_enabled,
      default_provider:
        patch.defaultProvider ? String(patch.defaultProvider).trim() : existing.default_provider,
      lightweight_model:
        patch.lightweightModel ? String(patch.lightweightModel).trim() : existing.lightweight_model,
      complex_model:
        patch.complexModel ? String(patch.complexModel).trim() : existing.complex_model,
      daily_spend_cap_zar:
        patch.dailySpendCapZar !== undefined
          ? Math.max(0, Number(patch.dailySpendCapZar))
          : existing.daily_spend_cap_zar,
      monthly_spend_cap_zar:
        patch.monthlySpendCapZar !== undefined
          ? Math.max(0, Number(patch.monthlySpendCapZar))
          : existing.monthly_spend_cap_zar,
      input_cost_per_1m_zar:
        patch.inputCostPer1mZar !== undefined
          ? Math.max(0, Number(patch.inputCostPer1mZar))
          : existing.input_cost_per_1m_zar,
      output_cost_per_1m_zar:
        patch.outputCostPer1mZar !== undefined
          ? Math.max(0, Number(patch.outputCostPer1mZar))
          : existing.output_cost_per_1m_zar,
      hosting_monthly_cost_zar:
        patch.hostingMonthlyCostZar !== undefined
          ? Math.max(0, Number(patch.hostingMonthlyCostZar))
          : existing.hosting_monthly_cost_zar,
      database_monthly_cost_zar:
        patch.databaseMonthlyCostZar !== undefined
          ? Math.max(0, Number(patch.databaseMonthlyCostZar))
          : existing.database_monthly_cost_zar,
      other_operating_monthly_cost_zar:
        patch.otherOperatingMonthlyCostZar !== undefined
          ? Math.max(0, Number(patch.otherOperatingMonthlyCostZar))
          : existing.other_operating_monthly_cost_zar,
    };

    db.prepare(`
      UPDATE ai_platform_settings
      SET ai_enabled = ?, default_provider = ?, lightweight_model = ?, complex_model = ?,
          daily_spend_cap_zar = ?, monthly_spend_cap_zar = ?,
          input_cost_per_1m_zar = ?, output_cost_per_1m_zar = ?,
          hosting_monthly_cost_zar = ?, database_monthly_cost_zar = ?,
          other_operating_monthly_cost_zar = ?, updated_at = ?
      WHERE id = 1
    `).run(
      next.ai_enabled,
      next.default_provider,
      next.lightweight_model,
      next.complex_model,
      next.daily_spend_cap_zar,
      next.monthly_spend_cap_zar,
      next.input_cost_per_1m_zar,
      next.output_cost_per_1m_zar,
      next.hosting_monthly_cost_zar,
      next.database_monthly_cost_zar,
      next.other_operating_monthly_cost_zar,
      nowIso
    );

    logAudit(adminUserId, 'update_platform_settings', 'ai_platform_settings', '1', patch, now);
    return db.prepare(`SELECT * FROM ai_platform_settings WHERE id = 1`).get();
  }

  function listReviewQueues() {
    const employers = db
      .prepare(`SELECT * FROM employer_profiles ORDER BY updated_at DESC LIMIT 100`)
      .all();
    const pendingBatches = db
      .prepare(`SELECT * FROM employer_bulk_batches ORDER BY created_at DESC LIMIT 50`)
      .all();
    const pendingVacancies = db
      .prepare(`SELECT * FROM employer_vacancies WHERE status = 'pending_approval' ORDER BY created_at DESC LIMIT 100`)
      .all();
    const auditLogs = db
      .prepare(`SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 100`)
      .all();
    return { employers, pendingBatches, pendingVacancies, auditLogs };
  }

  return {
    getAnalytics,
    suspendUser,
    updateSubscriptionPlan,
    updatePromotionPricing,
    updatePlatformSettings,
    listReviewQueues,
  };
}
