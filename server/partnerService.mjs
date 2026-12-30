import crypto from 'node:crypto';

const ALLOWED_PARTNER_CATEGORIES = new Set([
  'training',
  'online_learning',
  'certification',
  'skills_assessment',
  'cv_service',
  'career_development',
  'recruitment_agency',
]);

const ALLOWED_CAMPAIGN_STATUSES = new Set(['active', 'paused', 'ended']);
const ALLOWED_COMMISSION_TYPES = new Set(['cpa_zar', 'percent', 'cpl_zar']);

function validateDestinationUrl(rawUrl) {
  const clean = String(rawUrl ?? '').trim();
  const parsed = new URL(clean);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Partner destination URL must use http:// or https://');
  }
  return parsed.toString();
}

export function createPartnerService(store) {
  const { db } = store;

  function listPublicPartners() {
    return db
      .prepare(`
        SELECT id, name, category, description, destination_url, referral_code,
               campaign_status, disclosure_text, updated_at
        FROM partners
        WHERE active = 1 AND campaign_status = 'active'
        ORDER BY name ASC
      `)
      .all()
      .map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        description: p.description,
        destinationUrl: p.destination_url,
        referralCode: p.referral_code,
        disclosureText: p.disclosure_text,
        updatedAt: p.updated_at,
      }));
  }

  function recordReferralClick({ partnerId, userId = null, referrerPath = '', now = new Date() }) {
    const partner = db
      .prepare(`SELECT * FROM partners WHERE id = ? AND active = 1 AND campaign_status = 'active'`)
      .get(partnerId);
    if (!partner) {
      const err = new Error('Active partner not found.');
      err.statusCode = 404;
      throw err;
    }

    const clickId = `clk_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    db.prepare(`
      INSERT INTO referral_clicks (id, partner_id, user_id, referral_code, referrer_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(clickId, partner.id, userId ?? null, partner.referral_code, String(referrerPath ?? '').slice(0, 200), nowIso);

    const targetUrl = new URL(partner.destination_url);
    targetUrl.searchParams.set('ref', partner.referral_code);
    targetUrl.searchParams.set('hg_click', clickId);

    return {
      clickId,
      partnerId: partner.id,
      referralCode: partner.referral_code,
      outboundUrl: targetUrl.toString(),
      disclosureText: partner.disclosure_text,
    };
  }

  function adminUpsertPartner({ adminUserId, payload, now = new Date() }) {
    const name = String(payload?.name ?? '').trim();
    if (name.length < 2 || name.length > 120) {
      const err = new Error('Partner name must be between 2 and 120 characters.');
      err.statusCode = 400;
      throw err;
    }
    const category = ALLOWED_PARTNER_CATEGORIES.has(payload?.category)
      ? payload.category
      : 'training';
    const destinationUrl = validateDestinationUrl(payload?.destinationUrl);
    const referralCode = String(
      payload?.referralCode ?? `HG-${name.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 8)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`
    )
      .trim()
      .slice(0, 48);
    const campaignStatus = ALLOWED_CAMPAIGN_STATUSES.has(payload?.campaignStatus)
      ? payload.campaignStatus
      : 'active';
    const commissionType = ALLOWED_COMMISSION_TYPES.has(payload?.commissionType)
      ? payload.commissionType
      : 'cpa_zar';
    const commissionValue = Math.max(0, Number(payload?.commissionValue ?? 0) || 0);
    const disclosureText =
      String(payload?.disclosureText ?? '').trim() ||
      'Referral partner: HuntGrid may earn a commission if you sign up through this link. Ordinary job discovery remains free.';
    const active = payload?.active === false ? 0 : 1;
    const id = payload?.id || `prt_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    db.prepare(`
      INSERT INTO partners (
        id, name, category, description, destination_url, referral_code,
        campaign_status, commission_type, commission_value, disclosure_text,
        active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        category = excluded.category,
        description = excluded.description,
        destination_url = excluded.destination_url,
        campaign_status = excluded.campaign_status,
        commission_type = excluded.commission_type,
        commission_value = excluded.commission_value,
        disclosure_text = excluded.disclosure_text,
        active = excluded.active,
        updated_at = excluded.updated_at
    `).run(
      id,
      name,
      category,
      String(payload?.description ?? '').trim().slice(0, 1000),
      destinationUrl,
      referralCode,
      campaignStatus,
      commissionType,
      commissionValue,
      disclosureText.slice(0, 500),
      active,
      nowIso,
      nowIso
    );

    db.prepare(`
      INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
      VALUES (?, 'upsert_partner', 'partner', ?, ?, ?)
    `).run(adminUserId, id, JSON.stringify({ name, category, campaignStatus }), nowIso);

    return db.prepare(`SELECT * FROM partners WHERE id = ?`).get(id);
  }

  function adminRecordConversion({
    adminUserId,
    partnerId,
    clickId = null,
    externalReference,
    evidenceSource,
    commissionZarCents,
    status = 'confirmed',
    now = new Date(),
  }) {
    const cleanRef = String(externalReference ?? '').trim();
    const cleanEvidence = String(evidenceSource ?? '').trim();
    if (!cleanRef || !cleanEvidence) {
      const err = new Error(
        'Verifiable partner externalReference and evidenceSource are required to record a conversion.'
      );
      err.statusCode = 400;
      throw err;
    }
    const partner = db.prepare(`SELECT id FROM partners WHERE id = ?`).get(partnerId);
    if (!partner) {
      const err = new Error('Partner not found.');
      err.statusCode = 404;
      throw err;
    }
    const cents = Math.max(0, Math.round(Number(commissionZarCents ?? 0) || 0));
    const id = `conv_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    db.prepare(`
      INSERT INTO referral_conversions (
        id, partner_id, click_id, external_reference, evidence_source,
        commission_zar_cents, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, partnerId, clickId, cleanRef, cleanEvidence, cents, status, nowIso);

    db.prepare(`
      INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
      VALUES (?, 'record_referral_conversion', 'referral_conversion', ?, ?, ?)
    `).run(
      adminUserId,
      id,
      JSON.stringify({ partnerId, externalReference: cleanRef, commissionZarCents: cents }),
      nowIso
    );

    return db.prepare(`SELECT * FROM referral_conversions WHERE id = ?`).get(id);
  }

  function adminGetPartnerReport() {
    const partners = db.prepare(`SELECT * FROM partners ORDER BY created_at DESC`).all();
    return partners.map((p) => {
      const clicks = db
        .prepare(`SELECT COUNT(*) AS cnt FROM referral_clicks WHERE partner_id = ?`)
        .get(p.id)?.cnt ?? 0;
      const conv = db
        .prepare(`
          SELECT COUNT(*) AS cnt, COALESCE(SUM(commission_zar_cents), 0) AS total_cents
          FROM referral_conversions
          WHERE partner_id = ? AND status = 'confirmed'
        `)
        .get(p.id);
      return {
        ...p,
        clicksCount: Number(clicks),
        confirmedConversionsCount: Number(conv?.cnt ?? 0),
        confirmedCommissionZarCents: Number(conv?.total_cents ?? 0),
      };
    });
  }

  return {
    listPublicPartners,
    recordReferralClick,
    adminUpsertPartner,
    adminRecordConversion,
    adminGetPartnerReport,
  };
}
