import crypto from 'node:crypto';
import { getStudentEligibility, resolveUserEntitlements } from './quotaService.mjs';

const PERIOD_DAYS = 30;
const GRACE_DAYS = 3;

export function getPaystackConfig(options = {}) {
  const secretKey = String(options.secretKey ?? process.env.PAYSTACK_SECRET_KEY ?? '').trim();
  const publicKey = String(options.publicKey ?? process.env.PAYSTACK_PUBLIC_KEY ?? '').trim();
  const webhookSecret = String(
    options.webhookSecret ?? process.env.PAYSTACK_WEBHOOK_SECRET ?? secretKey
  ).trim();
  const callbackUrl = String(
    options.callbackUrl ?? process.env.PAYSTACK_CALLBACK_URL ?? 'http://localhost:5173/?view=pricing'
  ).trim();

  const configured = secretKey.length >= 12;
  const mode = !configured
    ? 'unconfigured'
    : secretKey.startsWith('sk_live_')
    ? 'live'
    : 'test';

  return {
    configured,
    mode,
    secretKey,
    publicKey,
    webhookSecret,
    callbackUrl,
    planCodes: {
      plus: String(options.planPlusCode ?? process.env.PAYSTACK_PLAN_PLUS_CODE ?? '').trim(),
      student: String(
        options.planStudentCode ?? process.env.PAYSTACK_PLAN_STUDENT_CODE ?? ''
      ).trim(),
    },
  };
}

export function verifyPaystackWebhookSignature(rawBody, signatureHeader, webhookSecret) {
  if (!webhookSecret || !signatureHeader) return false;
  const cleanSig = String(signatureHeader).trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(cleanSig)) return false;
  const expected = crypto
    .createHmac('sha512', webhookSecret)
    .update(rawBody)
    .digest('hex')
    .toLowerCase();
  const a = Buffer.from(cleanSig, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function listSubscriptionPlans(db) {
  const rows = db
    .prepare(
      `SELECT plan_code, display_name, price_zar_cents, billing_interval,
              daily_chat_limit, daily_search_limit, requires_student_verification,
              description, active, updated_at
       FROM subscription_plans
       WHERE active = 1
       ORDER BY price_zar_cents ASC`
    )
    .all();

  return rows.map((row) => ({
    planCode: row.plan_code,
    displayName: row.display_name,
    priceZarCents: row.price_zar_cents,
    priceZarFormatted: `R${(row.price_zar_cents / 100).toFixed(row.price_zar_cents % 100 === 0 ? 0 : 2)}`,
    billingInterval: row.billing_interval,
    dailyChatLimit: row.daily_chat_limit,
    dailySearchLimit: row.daily_search_limit,
    monthlyEquivalentChat30d: row.daily_chat_limit * 30,
    monthlyEquivalentSearch30d: row.daily_search_limit * 30,
    requiresStudentVerification: row.requires_student_verification === 1,
    description: row.description,
    recurringTerms:
      row.price_zar_cents === 0
        ? 'Free forever. No card required.'
        : `Billed monthly in ZAR (R${(row.price_zar_cents / 100).toFixed(2)}/month). Daily AI allowances reset at midnight Africa/Johannesburg time and do not roll over. Cancel anytime from your subscription settings; access continues until the end of your paid period.`,
    updatedAt: row.updated_at,
  }));
}

export function createBillingService(store, options = {}) {
  const { db } = store;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  function getConfig() {
    return getPaystackConfig(options.paystackOptions ?? {});
  }

  async function initializeSubscriptionCheckout({
    userId,
    email,
    planCode,
    now = new Date(),
  }) {
    if (!userId || !email) {
      throw new Error('Authenticated user and email are required for checkout.');
    }
    if (planCode !== 'plus' && planCode !== 'student') {
      const err = new Error('Only HuntGrid Plus and HuntGrid Student require checkout.');
      err.statusCode = 400;
      throw err;
    }

    if (planCode === 'student') {
      const eligibility = getStudentEligibility(db, userId, now);
      if (!eligibility.eligible) {
        const err = new Error(
          `HuntGrid Student requires an approved student verification first (current status: ${eligibility.status}).`
        );
        err.statusCode = 403;
        err.code = 'STUDENT_VERIFICATION_REQUIRED';
        throw err;
      }
    }

    const plan = db
      .prepare(
        `SELECT plan_code, display_name, price_zar_cents, active
         FROM subscription_plans WHERE plan_code = ?`
      )
      .get(planCode);
    if (!plan || plan.active !== 1) {
      const err = new Error('Selected subscription plan is not available.');
      err.statusCode = 404;
      throw err;
    }

    const cfg = getConfig();
    const reference = `hg_sub_${planCode}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const txId = `tx_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const purpose = planCode === 'student' ? 'subscription_student' : 'subscription_plus';
    const metadata = {
      userId,
      planCode,
      purpose,
      billingInterval: 'monthly',
    };

    db.prepare(`
      INSERT INTO payment_transactions (
        id, user_id, reference, provider, purpose, amount_zar_cents, currency,
        status, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'paystack', ?, ?, 'ZAR', ?, ?, ?, ?)
    `).run(
      txId,
      userId,
      reference,
      purpose,
      plan.price_zar_cents,
      cfg.configured ? 'initialized' : 'pending',
      JSON.stringify(metadata),
      nowIso,
      nowIso
    );

    if (!cfg.configured) {
      return {
        ok: false,
        statusCode: 503,
        code: 'PAYSTACK_NOT_CONFIGURED',
        mode: 'unconfigured',
        reference,
        transactionId: txId,
        amountZarCents: plan.price_zar_cents,
        currency: 'ZAR',
        error:
          'Paystack credentials (PAYSTACK_SECRET_KEY) are not configured on the backend yet. No charge was processed and your subscription was not activated.',
      };
    }

    const paystackBody = {
      email,
      amount: plan.price_zar_cents,
      currency: 'ZAR',
      reference,
      callback_url: cfg.callbackUrl,
      metadata,
    };
    const paystackPlanCode = cfg.planCodes[planCode];
    if (paystackPlanCode) {
      paystackBody.plan = paystackPlanCode;
    }

    const res = await fetchImpl('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.secretKey}`,
      },
      body: JSON.stringify(paystackBody),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.status || !json?.data?.authorization_url) {
      db.prepare(
        `UPDATE payment_transactions SET status = 'failed', updated_at = ? WHERE id = ?`
      ).run(new Date().toISOString(), txId);
      return {
        ok: false,
        statusCode: 502,
        code: 'PAYSTACK_INIT_FAILED',
        mode: cfg.mode,
        reference,
        error: json?.message || 'Paystack transaction initialization failed.',
      };
    }

    return {
      ok: true,
      statusCode: 200,
      mode: cfg.mode,
      reference,
      transactionId: txId,
      authorizationUrl: json.data.authorization_url,
      accessCode: json.data.access_code ?? null,
      amountZarCents: plan.price_zar_cents,
      currency: 'ZAR',
      recurringTerms: `Monthly recurring subscription at R${(plan.price_zar_cents / 100).toFixed(2)}/month. Cancel anytime.`,
    };
  }

  async function initializePromotionCheckout({
    userId,
    email,
    employerId,
    vacancyId,
    promotionType,
    now = new Date(),
  }) {
    const vacancy = db
      .prepare(
        `SELECT id, employer_id, owner_user_id, title, status
         FROM employer_vacancies WHERE id = ? AND employer_id = ? AND owner_user_id = ?`
      )
      .get(vacancyId, employerId, userId);
    if (!vacancy) {
      const err = new Error('Vacancy not found for this employer account.');
      err.statusCode = 404;
      throw err;
    }
    if (vacancy.status === 'rejected' || vacancy.status === 'closed' || vacancy.status === 'expired') {
      const err = new Error('Cannot promote a rejected, closed, or expired vacancy.');
      err.statusCode = 400;
      throw err;
    }

    const pricing = db
      .prepare(
        `SELECT promotion_type, label, duration_days, price_zar_cents, active
         FROM employer_promotion_pricing WHERE promotion_type = ?`
      )
      .get(promotionType);
    if (!pricing || pricing.active !== 1) {
      const err = new Error('Selected promotion package is not available.');
      err.statusCode = 404;
      throw err;
    }

    const cfg = getConfig();
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const reference = `hg_promo_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const txId = `tx_${crypto.randomUUID()}`;
    const promoId = `promo_${crypto.randomUUID()}`;
    const metadata = {
      userId,
      employerId,
      vacancyId,
      promotionId: promoId,
      promotionType,
      durationDays: pricing.duration_days,
      purpose: 'employer_promotion',
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO payment_transactions (
          id, user_id, reference, provider, purpose, amount_zar_cents, currency,
          status, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'paystack', 'employer_promotion', ?, 'ZAR', ?, ?, ?, ?)
      `).run(
        txId,
        userId,
        reference,
        pricing.price_zar_cents,
        cfg.configured ? 'initialized' : 'pending',
        JSON.stringify(metadata),
        nowIso,
        nowIso
      );

      db.prepare(`
        INSERT INTO employer_promotions (
          id, employer_id, vacancy_id, promotion_type, duration_days,
          amount_zar_cents, status, payment_transaction_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending_payment', ?, ?)
      `).run(
        promoId,
        employerId,
        vacancyId,
        promotionType,
        pricing.duration_days,
        pricing.price_zar_cents,
        txId,
        nowIso
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (!cfg.configured) {
      return {
        ok: false,
        statusCode: 503,
        code: 'PAYSTACK_NOT_CONFIGURED',
        mode: 'unconfigured',
        reference,
        transactionId: txId,
        promotionId: promoId,
        amountZarCents: pricing.price_zar_cents,
        currency: 'ZAR',
        error:
          'Paystack credentials are not configured yet. Promotion remains pending_payment until verified server-side payment confirmation.',
      };
    }

    const res = await fetchImpl('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.secretKey}`,
      },
      body: JSON.stringify({
        email,
        amount: pricing.price_zar_cents,
        currency: 'ZAR',
        reference,
        callback_url: cfg.callbackUrl,
        metadata,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.status || !json?.data?.authorization_url) {
      db.prepare(
        `UPDATE payment_transactions SET status = 'failed', updated_at = ? WHERE id = ?`
      ).run(new Date().toISOString(), txId);
      return {
        ok: false,
        statusCode: 502,
        code: 'PAYSTACK_INIT_FAILED',
        mode: cfg.mode,
        reference,
        promotionId: promoId,
        error: json?.message || 'Paystack promotion checkout initialization failed.',
      };
    }

    return {
      ok: true,
      statusCode: 200,
      mode: cfg.mode,
      reference,
      transactionId: txId,
      promotionId: promoId,
      authorizationUrl: json.data.authorization_url,
      amountZarCents: pricing.price_zar_cents,
      currency: 'ZAR',
    };
  }

  function applyConfirmedPayment(txRow, payloadData, nowDate) {
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const receiptNumber = `HG-${nowDate.getUTCFullYear()}-${txRow.reference.slice(-8).toUpperCase()}`;

    db.prepare(`
      UPDATE payment_transactions
      SET status = 'succeeded',
          paystack_transaction_id = ?,
          receipt_number = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      String(payloadData?.id ?? payloadData?.reference ?? txRow.reference),
      receiptNumber,
      nowIso,
      txRow.id
    );

    let meta = {};
    try {
      meta = JSON.parse(txRow.metadata_json || '{}');
    } catch {
      meta = {};
    }

    if (txRow.purpose === 'subscription_plus' || txRow.purpose === 'subscription_student') {
      const planCode = txRow.purpose === 'subscription_student' ? 'student' : 'plus';
      if (planCode === 'student') {
        const student = getStudentEligibility(db, txRow.user_id, nowDate);
        if (!student.eligible) {
          throw new Error('Cannot activate Student plan without approved student verification.');
        }
      }
      const periodEndIso = new Date(nowMs + PERIOD_DAYS * 86_400_000).toISOString();
      const subId = `sub_${crypto.randomUUID()}`;
      db.prepare(`
        INSERT INTO user_subscriptions (
          id, user_id, plan_code, status, current_period_start, current_period_end,
          cancel_at_period_end, canceled_at, grace_until,
          paystack_customer_code, paystack_subscription_code, updated_at
        ) VALUES (?, ?, ?, 'active', ?, ?, 0, NULL, NULL, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          plan_code = excluded.plan_code,
          status = 'active',
          current_period_start = excluded.current_period_start,
          current_period_end = excluded.current_period_end,
          cancel_at_period_end = 0,
          canceled_at = NULL,
          grace_until = NULL,
          paystack_customer_code = COALESCE(excluded.paystack_customer_code, user_subscriptions.paystack_customer_code),
          paystack_subscription_code = COALESCE(excluded.paystack_subscription_code, user_subscriptions.paystack_subscription_code),
          updated_at = excluded.updated_at
      `).run(
        subId,
        txRow.user_id,
        planCode,
        nowIso,
        periodEndIso,
        payloadData?.customer?.customer_code ?? null,
        payloadData?.subscription_code ?? null,
        nowIso
      );
      return { activated: 'subscription', planCode, periodEndIso, receiptNumber };
    }

    if (txRow.purpose === 'employer_promotion' && meta.promotionId) {
      const promo = db
        .prepare(`SELECT * FROM employer_promotions WHERE id = ?`)
        .get(meta.promotionId);
      if (promo) {
        const endsAtIso = new Date(nowMs + promo.duration_days * 86_400_000).toISOString();
        db.prepare(`
          UPDATE employer_promotions
          SET status = 'active', starts_at = ?, ends_at = ?
          WHERE id = ?
        `).run(nowIso, endsAtIso, promo.id);

        if (promo.promotion_type.startsWith('featured')) {
          db.prepare(`
            UPDATE employer_vacancies
            SET is_featured = 1, featured_until = ?, updated_at = ?
            WHERE id = ?
          `).run(endsAtIso, nowIso, promo.vacancy_id);
        } else if (promo.promotion_type.startsWith('urgent')) {
          db.prepare(`
            UPDATE employer_vacancies
            SET is_urgent = 1, urgent_until = ?, updated_at = ?
            WHERE id = ?
          `).run(endsAtIso, nowIso, promo.vacancy_id);
        }
        return { activated: 'employer_promotion', promotionId: promo.id, endsAtIso, receiptNumber };
      }
    }

    return { activated: null, receiptNumber };
  }

  function processPaystackWebhook({ rawBody, signatureHeader, now = new Date() }) {
    const cfg = getConfig();
    if (!cfg.webhookSecret) {
      return {
        ok: false,
        statusCode: 503,
        code: 'WEBHOOK_SECRET_NOT_CONFIGURED',
        error: 'Paystack webhook secret is not configured.',
      };
    }

    const bodyBuffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : Buffer.from(String(rawBody ?? ''), 'utf8');

    const signatureValid = verifyPaystackWebhookSignature(
      bodyBuffer,
      signatureHeader,
      cfg.webhookSecret
    );
    if (!signatureValid) {
      return {
        ok: false,
        statusCode: 401,
        code: 'INVALID_WEBHOOK_SIGNATURE',
        error: 'Invalid Paystack webhook signature.',
      };
    }

    let eventPayload;
    try {
      eventPayload = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      return { ok: false, statusCode: 400, code: 'INVALID_JSON', error: 'Malformed JSON body.' };
    }

    const eventType = String(eventPayload?.event ?? '').trim();
    const data = eventPayload?.data ?? {};
    const reference = String(data?.reference ?? '').trim();
    const eventId = String(
      eventPayload?.event_id ??
        `${eventType}:${data?.id ?? reference ?? crypto.createHash('sha256').update(bodyBuffer).digest('hex').slice(0, 16)}`
    );
    const payloadHash = crypto.createHash('sha256').update(bodyBuffer).digest('hex');
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db
        .prepare(`SELECT id, status FROM webhook_events WHERE event_id = ?`)
        .get(eventId);
      if (existing) {
        db.exec('COMMIT');
        return {
          ok: true,
          statusCode: 200,
          duplicate: true,
          eventId,
          eventType,
        };
      }

      let outcome = { eventType, handled: false };

      if (eventType === 'charge.success') {
        const tx = db
          .prepare(`SELECT * FROM payment_transactions WHERE reference = ?`)
          .get(reference);
        if (tx) {
          if (
            typeof data?.amount === 'number' &&
            data.amount !== tx.amount_zar_cents
          ) {
            throw new Error(
              `Amount mismatch for ${reference}: expected ${tx.amount_zar_cents}, got ${data.amount}`
            );
          }
          outcome = {
            ...outcome,
            handled: true,
            ...applyConfirmedPayment(tx, data, nowDate),
          };
        }
      } else if (eventType === 'charge.failed' || eventType === 'invoice.payment_failed') {
        if (reference) {
          db.prepare(
            `UPDATE payment_transactions SET status = 'failed', updated_at = ? WHERE reference = ?`
          ).run(nowIso, reference);
        }
        const subCode = data?.subscription?.subscription_code ?? data?.subscription_code;
        if (subCode) {
          const graceUntilIso = new Date(
            nowDate.getTime() + GRACE_DAYS * 86_400_000
          ).toISOString();
          db.prepare(`
            UPDATE user_subscriptions
            SET status = 'grace_period', grace_until = ?, updated_at = ?
            WHERE paystack_subscription_code = ?
          `).run(graceUntilIso, nowIso, subCode);
        }
        outcome = { ...outcome, handled: true, paymentStatus: 'failed' };
      } else if (
        eventType === 'subscription.disable' ||
        eventType === 'subscription.not_renew'
      ) {
        const subCode = data?.subscription_code;
        if (subCode) {
          db.prepare(`
            UPDATE user_subscriptions
            SET status = 'canceled', cancel_at_period_end = 1, canceled_at = ?, updated_at = ?
            WHERE paystack_subscription_code = ?
          `).run(nowIso, nowIso, subCode);
        }
        outcome = { ...outcome, handled: true, subscriptionStatus: 'canceled' };
      } else if (eventType === 'refund.processed') {
        const tx = db
          .prepare(`SELECT * FROM payment_transactions WHERE reference = ?`)
          .get(reference);
        if (tx) {
          applyRefundInternal(tx, 'paystack-webhook', nowIso);
          outcome = { ...outcome, handled: true, refunded: true };
        }
      }

      db.prepare(`
        INSERT INTO webhook_events (
          provider, event_id, event_type, payload_hash, signature_verified, status, processed_at
        ) VALUES ('paystack', ?, ?, ?, 1, 'processed', ?)
      `).run(eventId, eventType, payloadHash, nowIso);

      db.exec('COMMIT');
      return {
        ok: true,
        statusCode: 200,
        duplicate: false,
        eventId,
        ...outcome,
      };
    } catch (err) {
      db.exec('ROLLBACK');
      db.prepare(`
        INSERT OR IGNORE INTO webhook_events (
          provider, event_id, event_type, payload_hash, signature_verified, status, error_message, processed_at
        ) VALUES ('paystack', ?, ?, ?, 1, 'failed', ?, ?)
      `).run(
        eventId,
        eventType,
        payloadHash,
        err instanceof Error ? err.message : 'Webhook processing failed',
        nowIso
      );
      return {
        ok: false,
        statusCode: 400,
        code: 'WEBHOOK_PROCESSING_ERROR',
        error: err instanceof Error ? err.message : 'Webhook processing failed',
      };
    }
  }

  function applyRefundInternal(txRow, reason, nowIso) {
    db.prepare(
      `UPDATE payment_transactions SET status = 'refunded', updated_at = ? WHERE id = ?`
    ).run(nowIso, txRow.id);

    if (txRow.purpose === 'subscription_plus' || txRow.purpose === 'subscription_student') {
      db.prepare(`
        UPDATE user_subscriptions
        SET status = 'expired', cancel_at_period_end = 1, current_period_end = ?, updated_at = ?
        WHERE user_id = ?
      `).run(nowIso, nowIso, txRow.user_id);
    } else if (txRow.purpose === 'employer_promotion') {
      const promo = db
        .prepare(`SELECT * FROM employer_promotions WHERE payment_transaction_id = ?`)
        .get(txRow.id);
      if (promo) {
        db.prepare(`UPDATE employer_promotions SET status = 'refunded' WHERE id = ?`).run(
          promo.id
        );
        if (promo.promotion_type.startsWith('featured')) {
          db.prepare(
            `UPDATE employer_vacancies SET is_featured = 0, featured_until = NULL, updated_at = ? WHERE id = ?`
          ).run(nowIso, promo.vacancy_id);
        } else {
          db.prepare(
            `UPDATE employer_vacancies SET is_urgent = 0, urgent_until = NULL, updated_at = ? WHERE id = ?`
          ).run(nowIso, promo.vacancy_id);
        }
      }
    }
    return { transactionId: txRow.id, reason };
  }

  function cancelSubscription({ userId, now = new Date() }) {
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const sub = db
      .prepare(`SELECT * FROM user_subscriptions WHERE user_id = ?`)
      .get(userId);
    if (!sub || sub.plan_code === 'free' || sub.status === 'expired') {
      return {
        ok: false,
        statusCode: 400,
        error: 'No active paid subscription to cancel.',
      };
    }

    db.prepare(`
      UPDATE user_subscriptions
      SET status = 'canceled', cancel_at_period_end = 1, canceled_at = ?, updated_at = ?
      WHERE user_id = ?
    `).run(nowIso, nowIso, userId);

    return {
      ok: true,
      statusCode: 200,
      message:
        'Subscription cancelled. Your current AI allowances remain active until the end of the paid period.',
      entitlements: resolveUserEntitlements(db, userId, now),
    };
  }

  function adminRefundTransaction({ adminUserId, transactionId, reason = '', now = new Date() }) {
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const tx = db
      .prepare(`SELECT * FROM payment_transactions WHERE id = ? OR reference = ?`)
      .get(transactionId, transactionId);
    if (!tx) {
      const err = new Error('Transaction not found.');
      err.statusCode = 404;
      throw err;
    }
    if (tx.status !== 'succeeded') {
      const err = new Error(`Only succeeded transactions can be refunded (current: ${tx.status}).`);
      err.statusCode = 400;
      throw err;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      applyRefundInternal(tx, reason, nowIso);
      db.prepare(`
        INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
        VALUES (?, 'refund_transaction', 'payment_transaction', ?, ?, ?)
      `).run(
        adminUserId,
        tx.id,
        JSON.stringify({ reference: tx.reference, amountZarCents: tx.amount_zar_cents, reason }),
        nowIso
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return {
      ok: true,
      transactionId: tx.id,
      reference: tx.reference,
      status: 'refunded',
      amountZarCents: tx.amount_zar_cents,
    };
  }

  function listUserPayments(userId) {
    return db
      .prepare(`
        SELECT id, reference, provider, purpose, amount_zar_cents, currency,
               status, receipt_number, created_at, updated_at
        FROM payment_transactions
        WHERE user_id = ?
        ORDER BY created_at DESC
        LIMIT 50
      `)
      .all(userId);
  }

  return {
    getConfig,
    listPlans: () => listSubscriptionPlans(db),
    initializeSubscriptionCheckout,
    initializePromotionCheckout,
    processPaystackWebhook,
    cancelSubscription,
    adminRefundTransaction,
    listUserPayments,
  };
}
