import crypto from 'node:crypto';
import { getUserRoleRecord, setUserRoleRecord } from './quotaService.mjs';
import { loadPublishedEmployerOpportunities } from './ai/service.mjs';

const VALID_CATEGORIES = new Set([
  'Job',
  'Bursary',
  'Scholarship',
  'Internship',
  'Learnership',
  'Freelance',
  'Graduate Programme',
]);

const VALID_WORK_MODES = new Set([
  'remote-worldwide',
  'remote-country',
  'remote-region',
  'hybrid',
  'onsite',
]);

const VALID_COUNTRIES = new Set(['ZA', 'GB', 'US', 'CA', 'DE', 'AU', 'NL']);
const VALID_APPLICATION_STATUSES = new Set([
  'submitted',
  'reviewing',
  'shortlisted',
  'interview',
  'offer',
  'rejected',
  'withdrawn',
]);

function slugifyCompany(name) {
  const base = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'employer'}-${crypto.randomBytes(3).toString('hex')}`;
}

function buildDedupeFingerprint(title, city, countryCode) {
  const normalized = `${String(title ?? '').trim().toLowerCase()}|${String(city ?? '').trim().toLowerCase()}|${String(countryCode ?? 'ZA').trim().toUpperCase()}`;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function validateSafeUrl(url) {
  const clean = String(url ?? '').trim();
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw badRequest('URL must start with http:// or https://');
    }
    return parsed.toString();
  } catch {
    throw badRequest('Invalid URL format. Use a valid https:// address.');
  }
}

function parseCsvLines(csvText) {
  const lines = String(csvText ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { headers: [], rows: [] };

  const parseLine = (line) => {
    const cells = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  };

  const headers = parseLine(lines[0]).map((h) => h.toLowerCase().trim());
  const rows = [];
  for (let idx = 1; idx < lines.length; idx += 1) {
    const values = parseLine(lines[idx]);
    const record = {};
    headers.forEach((h, i) => {
      record[h] = values[i] ?? '';
    });
    rows.push({ rowNumber: idx + 1, record });
  }
  return { headers, rows };
}

function validateVacancyInput(raw) {
  const title = String(raw.title ?? '').trim();
  if (title.length < 4 || title.length > 140) {
    throw badRequest('Vacancy title must be between 4 and 140 characters.');
  }
  const description = String(raw.description ?? '').trim();
  if (description.length < 30 || description.length > 12_000) {
    throw badRequest('Vacancy description must be at least 30 characters.');
  }
  const category = VALID_CATEGORIES.has(raw.category) ? raw.category : 'Job';
  const countryCode = VALID_COUNTRIES.has(String(raw.countryCode ?? 'ZA').toUpperCase())
    ? String(raw.countryCode ?? 'ZA').toUpperCase()
    : 'ZA';
  const workMode = VALID_WORK_MODES.has(raw.workMode) ? raw.workMode : 'onsite';
  const region = String(raw.region ?? '').trim().slice(0, 80);
  const city = String(raw.city ?? '').trim().slice(0, 80);
  const applicationUrl = validateSafeUrl(raw.applicationUrl ?? '');

  const salaryMin =
    raw.salaryMin !== undefined && raw.salaryMin !== null && raw.salaryMin !== ''
      ? Number(raw.salaryMin)
      : null;
  const salaryMax =
    raw.salaryMax !== undefined && raw.salaryMax !== null && raw.salaryMax !== ''
      ? Number(raw.salaryMax)
      : null;
  if (salaryMin !== null && (!Number.isFinite(salaryMin) || salaryMin < 0)) {
    throw badRequest('Minimum salary must be a valid non-negative number.');
  }
  if (salaryMax !== null && (!Number.isFinite(salaryMax) || salaryMax < 0)) {
    throw badRequest('Maximum salary must be a valid non-negative number.');
  }
  if (salaryMin !== null && salaryMax !== null && salaryMax < salaryMin) {
    throw badRequest('Maximum salary cannot be lower than minimum salary.');
  }

  const salaryCurrency = ['ZAR', 'USD', 'GBP', 'EUR', 'CAD', 'AUD'].includes(
    String(raw.salaryCurrency ?? 'ZAR').toUpperCase()
  )
    ? String(raw.salaryCurrency ?? 'ZAR').toUpperCase()
    : 'ZAR';
  const salaryInterval = ['hourly', 'weekly', 'monthly', 'annual', 'once-off'].includes(
    String(raw.salaryInterval ?? 'monthly').toLowerCase()
  )
    ? String(raw.salaryInterval ?? 'monthly').toLowerCase()
    : 'monthly';

  const requirements = Array.isArray(raw.requirements)
    ? raw.requirements.map((r) => String(r).trim()).filter(Boolean).slice(0, 20)
    : typeof raw.requirements === 'string' && raw.requirements.trim()
    ? raw.requirements
        .split(';')
        .map((r) => r.trim())
        .filter(Boolean)
        .slice(0, 20)
    : [];

  return {
    title,
    description,
    category,
    countryCode,
    region,
    city,
    workMode,
    salaryMin: salaryMin !== null ? Math.round(salaryMin) : null,
    salaryMax: salaryMax !== null ? Math.round(salaryMax) : null,
    salaryCurrency,
    salaryInterval,
    requirements,
    applicationUrl,
    dedupeFingerprint: buildDedupeFingerprint(title, city, countryCode),
  };
}

export function createEmployerService(store) {
  const { db } = store;

  function getEmployerByOwner(userId) {
    return (
      db
        .prepare(`SELECT * FROM employer_profiles WHERE owner_user_id = ?`)
        .get(userId) ?? null
    );
  }

  function upsertEmployerProfile({ userId, payload, now = new Date() }) {
    const companyName = String(payload?.companyName ?? '').trim();
    const contactEmail = String(payload?.contactEmail ?? '').trim().toLowerCase();
    if (companyName.length < 2 || companyName.length > 120) {
      const err = new Error('Company name must be between 2 and 120 characters.');
      err.statusCode = 400;
      throw err;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
      const err = new Error('A valid company contact email is required.');
      err.statusCode = 400;
      throw err;
    }

    const website = validateSafeUrl(payload?.website ?? '');
    const logoUrl = validateSafeUrl(payload?.logoUrl ?? '');
    const description = String(payload?.description ?? '').trim().slice(0, 4000);
    const industry = String(payload?.industry ?? '').trim().slice(0, 80);
    const location = String(payload?.location ?? '').trim().slice(0, 120);
    const countryCode = VALID_COUNTRIES.has(String(payload?.countryCode ?? 'ZA').toUpperCase())
      ? String(payload?.countryCode ?? 'ZA').toUpperCase()
      : 'ZA';
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    const existing = getEmployerByOwner(userId);
    const id = existing?.id ?? `emp_${crypto.randomUUID()}`;
    const slug = existing?.slug ?? slugifyCompany(companyName);

    // Note: verification_status is NEVER writable by employer profile updates
    db.prepare(`
      INSERT INTO employer_profiles (
        id, owner_user_id, company_name, slug, description, website, industry,
        country_code, location, logo_url, contact_email, verification_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', ?, ?)
      ON CONFLICT(owner_user_id) DO UPDATE SET
        company_name = excluded.company_name,
        description = excluded.description,
        website = excluded.website,
        industry = excluded.industry,
        country_code = excluded.country_code,
        location = excluded.location,
        logo_url = excluded.logo_url,
        contact_email = excluded.contact_email,
        updated_at = excluded.updated_at
    `).run(
      id,
      userId,
      companyName,
      slug,
      description,
      website,
      industry,
      countryCode,
      location,
      logoUrl,
      contactEmail,
      nowIso,
      nowIso
    );

    const roleRec = getUserRoleRecord(db, userId);
    if (roleRec.role === 'job_seeker') {
      setUserRoleRecord(db, userId, 'employer', roleRec.suspended, roleRec.suspendedReason);
    }

    return getEmployerByOwner(userId);
  }

  function requestEmployerVerification({ userId, evidenceNotes, now = new Date() }) {
    const employer = getEmployerByOwner(userId);
    if (!employer) {
      const err = new Error('Create your employer company profile before requesting verification.');
      err.statusCode = 400;
      throw err;
    }
    const cleanEvidence = String(evidenceNotes ?? '').trim();
    if (cleanEvidence.length < 15) {
      const err = new Error(
        'Provide company registration details (e.g. CIPC registration number, official domain, or hiring contact) for verification.'
      );
      err.statusCode = 400;
      throw err;
    }
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    // Always enters pending_review — employers cannot self-approve!
    db.prepare(`
      UPDATE employer_profiles
      SET verification_status = 'pending_review',
          verification_evidence_notes = ?,
          updated_at = ?
      WHERE id = ?
    `).run(cleanEvidence.slice(0, 1500), nowIso, employer.id);

    return getEmployerByOwner(userId);
  }

  function getMonthlyPostedCount(employerId, now = new Date()) {
    const monthPrefix = (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 7);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM employer_vacancies WHERE employer_id = ? AND created_at >= ?`
      )
      .get(employerId, `${monthPrefix}-01T00:00:00.000Z`);
    return Number(row?.cnt ?? 0);
  }

  function createVacancy({ userId, payload, now = new Date() }) {
    const employer = getEmployerByOwner(userId);
    if (!employer) {
      const err = new Error('Create your employer profile before submitting vacancies.');
      err.statusCode = 400;
      throw err;
    }

    const monthlyCount = getMonthlyPostedCount(employer.id, now);
    if (monthlyCount >= employer.monthly_posting_quota) {
      const err = new Error(
        `Monthly posting quota reached (${employer.monthly_posting_quota} vacancies). Contact admin to adjust your quota.`
      );
      err.statusCode = 429;
      throw err;
    }

    const v = validateVacancyInput(payload);
    const duplicate = db
      .prepare(
        `SELECT id FROM employer_vacancies WHERE employer_id = ? AND dedupe_fingerprint = ?`
      )
      .get(employer.id, v.dedupeFingerprint);
    if (duplicate) {
      const err = new Error('A duplicate vacancy with the same title and location already exists.');
      err.statusCode = 409;
      throw err;
    }

    const id = `vac_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    // Verified employers publish directly; unverified employers go through admin review
    const status = employer.verification_status === 'verified' ? 'published' : 'pending_approval';

    db.prepare(`
      INSERT INTO employer_vacancies (
        id, employer_id, owner_user_id, title, category, country_code, region, city,
        work_mode, salary_min, salary_max, salary_currency, salary_interval,
        description, requirements_json, application_url, status, dedupe_fingerprint,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      employer.id,
      userId,
      v.title,
      v.category,
      v.countryCode,
      v.region,
      v.city,
      v.workMode,
      v.salaryMin,
      v.salaryMax,
      v.salaryCurrency,
      v.salaryInterval,
      v.description,
      JSON.stringify(v.requirements),
      v.applicationUrl,
      status,
      v.dedupeFingerprint,
      nowIso,
      nowIso
    );

    return db.prepare(`SELECT * FROM employer_vacancies WHERE id = ?`).get(id);
  }

  function bulkImportVacanciesCsv({ userId, csvText, now = new Date() }) {
    const employer = getEmployerByOwner(userId);
    if (!employer) {
      const err = new Error('Create your employer profile before importing bulk vacancies.');
      err.statusCode = 400;
      throw err;
    }

    const { rows } = parseCsvLines(csvText);
    if (rows.length === 0) {
      const err = new Error(
        'CSV must include a header row and at least one vacancy row (columns: title,description,category,country_code,city,work_mode,salary_min,salary_max,application_url).'
      );
      err.statusCode = 400;
      throw err;
    }

    const remainingQuota = Math.max(
      0,
      employer.monthly_posting_quota - getMonthlyPostedCount(employer.id, now)
    );
    const batchId = `batch_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    const errors = [];
    const seenFingerprints = new Set();
    const acceptedRecords = [];
    let duplicateRows = 0;
    let invalidRows = 0;

    for (const { rowNumber, record } of rows) {
      try {
        const validated = validateVacancyInput({
          title: record.title,
          description: record.description,
          category: record.category || 'Job',
          countryCode: record.country_code || record.countrycode || 'ZA',
          region: record.region || '',
          city: record.city || '',
          workMode: record.work_mode || record.workmode || 'onsite',
          salaryMin: record.salary_min || record.salarymin || null,
          salaryMax: record.salary_max || record.salarymax || null,
          salaryCurrency: record.salary_currency || 'ZAR',
          salaryInterval: record.salary_interval || 'monthly',
          requirements: record.requirements || '',
          applicationUrl: record.application_url || record.applicationurl || '',
        });

        const existingDb = db
          .prepare(
            `SELECT id FROM employer_vacancies WHERE employer_id = ? AND dedupe_fingerprint = ?`
          )
          .get(employer.id, validated.dedupeFingerprint);

        if (existingDb || seenFingerprints.has(validated.dedupeFingerprint)) {
          duplicateRows += 1;
          errors.push({
            rowNumber,
            reason: `Duplicate vacancy detected: "${validated.title}" (${validated.city || validated.countryCode})`,
          });
          continue;
        }

        if (acceptedRecords.length >= remainingQuota) {
          invalidRows += 1;
          errors.push({
            rowNumber,
            reason: `Skipped: monthly posting quota (${employer.monthly_posting_quota}) exceeded.`,
          });
          continue;
        }

        seenFingerprints.add(validated.dedupeFingerprint);
        acceptedRecords.push(validated);
      } catch (err) {
        invalidRows += 1;
        errors.push({
          rowNumber,
          reason: err instanceof Error ? err.message : 'Invalid row data',
        });
      }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO employer_bulk_batches (
          id, employer_id, owner_user_id, total_rows, accepted_rows,
          duplicate_rows, invalid_rows, status, errors_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)
      `).run(
        batchId,
        employer.id,
        userId,
        rows.length,
        acceptedRecords.length,
        duplicateRows,
        invalidRows,
        JSON.stringify(errors),
        nowIso
      );

      const insertVac = db.prepare(`
        INSERT INTO employer_vacancies (
          id, employer_id, owner_user_id, title, category, country_code, region, city,
          work_mode, salary_min, salary_max, salary_currency, salary_interval,
          description, requirements_json, application_url, status, bulk_batch_id,
          dedupe_fingerprint, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?, ?)
      `);

      for (const v of acceptedRecords) {
        insertVac.run(
          `vac_${crypto.randomUUID()}`,
          employer.id,
          userId,
          v.title,
          v.category,
          v.countryCode,
          v.region,
          v.city,
          v.workMode,
          v.salaryMin,
          v.salaryMax,
          v.salaryCurrency,
          v.salaryInterval,
          v.description,
          JSON.stringify(v.requirements),
          v.applicationUrl,
          batchId,
          v.dedupeFingerprint,
          nowIso,
          nowIso
        );
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return {
      batchId,
      status: 'pending_approval',
      totalRows: rows.length,
      acceptedRows: acceptedRecords.length,
      duplicateRows,
      invalidRows,
      errors,
    };
  }

  function applyToVacancy({
    applicantUserId,
    vacancyId,
    applicantName,
    applicantEmail,
    coverNote = '',
    cvConsentGranted = false,
    profileSnapshot = null,
    now = new Date(),
  }) {
    const vacancy = db
      .prepare(`SELECT id, employer_id, status FROM employer_vacancies WHERE id = ?`)
      .get(vacancyId);
    if (!vacancy || vacancy.status !== 'published') {
      const err = new Error('Vacancy is not currently open for applications.');
      err.statusCode = 404;
      throw err;
    }

    const name = String(applicantName ?? '').trim();
    const email = String(applicantEmail ?? '').trim().toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const err = new Error('Applicant name and valid email are required.');
      err.statusCode = 400;
      throw err;
    }

    // Respect applicant consent: only share permitted profile snapshot when explicitly granted
    const permittedSnapshot =
      cvConsentGranted === true && profileSnapshot && typeof profileSnapshot === 'object'
        ? {
            qualification: String(profileSnapshot.qualification ?? '').slice(0, 140),
            skills: Array.isArray(profileSnapshot.skills)
              ? profileSnapshot.skills.slice(0, 20)
              : [],
            experienceLevel: String(profileSnapshot.experienceLevel ?? 'unknown'),
            city: String(profileSnapshot.city ?? '').slice(0, 80),
          }
        : {};

    const id = `app_${crypto.randomUUID()}`;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    try {
      db.prepare(`
        INSERT INTO employer_applications (
          id, vacancy_id, employer_id, applicant_user_id, applicant_name,
          applicant_email, cover_note, cv_consent_granted, profile_snapshot_json,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?)
      `).run(
        id,
        vacancy.id,
        vacancy.employer_id,
        applicantUserId,
        name,
        email,
        String(coverNote ?? '').slice(0, 3000),
        cvConsentGranted === true ? 1 : 0,
        JSON.stringify(permittedSnapshot),
        nowIso,
        nowIso
      );
    } catch {
      const err = new Error('You have already applied to this vacancy.');
      err.statusCode = 409;
      throw err;
    }

    return db.prepare(`SELECT * FROM employer_applications WHERE id = ?`).get(id);
  }

  function getEmployerDashboard(userId, now = new Date()) {
    const employer = getEmployerByOwner(userId);
    if (!employer) {
      return {
        hasProfile: false,
        profile: null,
        vacancies: [],
        promotions: [],
        bulkBatches: [],
        applications: [],
        promotionPricing: listPromotionPricing(),
      };
    }

    const vacancies = db
      .prepare(`SELECT * FROM employer_vacancies WHERE employer_id = ? ORDER BY created_at DESC`)
      .all(employer.id);

    const promotions = db
      .prepare(`SELECT * FROM employer_promotions WHERE employer_id = ? ORDER BY created_at DESC`)
      .all(employer.id);

    const bulkBatches = db
      .prepare(`SELECT * FROM employer_bulk_batches WHERE employer_id = ? ORDER BY created_at DESC`)
      .all(employer.id)
      .map((b) => ({ ...b, errors: JSON.parse(b.errors_json || '[]') }));

    const applications = db
      .prepare(`
        SELECT a.id, a.vacancy_id, v.title AS vacancy_title, a.applicant_name,
               a.applicant_email, a.cover_note, a.cv_consent_granted,
               a.profile_snapshot_json, a.status, a.employer_notes, a.created_at, a.updated_at
        FROM employer_applications a
        JOIN employer_vacancies v ON v.id = a.vacancy_id
        WHERE a.employer_id = ?
        ORDER BY a.created_at DESC
      `)
      .all(employer.id)
      .map((a) => ({
        id: a.id,
        vacancyId: a.vacancy_id,
        vacancyTitle: a.vacancy_title,
        applicantName: a.applicant_name,
        applicantEmail: a.applicant_email,
        coverNote: a.cover_note,
        cvConsentGranted: a.cv_consent_granted === 1,
        // Never expose profile data unless applicant granted consent
        permittedProfile:
          a.cv_consent_granted === 1 ? JSON.parse(a.profile_snapshot_json || '{}') : null,
        status: a.status,
        employerNotes: a.employer_notes,
        createdAt: a.created_at,
        updatedAt: a.updated_at,
      }));

    return {
      hasProfile: true,
      profile: employer,
      monthlyPostedCount: getMonthlyPostedCount(employer.id, now),
      vacancies,
      promotions,
      bulkBatches,
      applications,
      promotionPricing: listPromotionPricing(),
    };
  }

  function getApplicantForEmployer({ userId, applicationId }) {
    const employer = getEmployerByOwner(userId);
    if (!employer) {
      const err = new Error('Employer profile required.');
      err.statusCode = 403;
      throw err;
    }
    const row = db
      .prepare(`SELECT * FROM employer_applications WHERE id = ?`)
      .get(applicationId);
    if (!row) {
      const err = new Error('Application not found.');
      err.statusCode = 404;
      throw err;
    }
    if (row.employer_id !== employer.id) {
      const err = new Error('Access denied: application belongs to another employer.');
      err.statusCode = 403;
      throw err;
    }
    return {
      ...row,
      cvConsentGranted: row.cv_consent_granted === 1,
      permittedProfile:
        row.cv_consent_granted === 1 ? JSON.parse(row.profile_snapshot_json || '{}') : null,
    };
  }

  function updateApplicationStatus({ userId, applicationId, status, employerNotes = '', now = new Date() }) {
    if (!VALID_APPLICATION_STATUSES.has(status)) {
      const err = new Error(`Invalid application status: ${String(status)}`);
      err.statusCode = 400;
      throw err;
    }
    const owned = getApplicantForEmployer({ userId, applicationId });
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    db.prepare(`
      UPDATE employer_applications
      SET status = ?, employer_notes = ?, updated_at = ?
      WHERE id = ?
    `).run(status, String(employerNotes ?? '').slice(0, 1000), nowIso, owned.id);
    return getApplicantForEmployer({ userId, applicationId });
  }

  function listPromotionPricing() {
    return db
      .prepare(`SELECT * FROM employer_promotion_pricing WHERE active = 1 ORDER BY price_zar_cents ASC`)
      .all()
      .map((p) => ({
        promotionType: p.promotion_type,
        label: p.label,
        durationDays: p.duration_days,
        priceZarCents: p.price_zar_cents,
        priceZarFormatted: `R${(p.price_zar_cents / 100).toFixed(2)}`,
        description: p.description,
        active: p.active === 1,
      }));
  }

  function adminReviewEmployer({ adminUserId, employerId, decision, notes = '', now = new Date() }) {
    if (!['verified', 'rejected', 'pending_review', 'unverified'].includes(decision)) {
      const err = new Error(`Invalid verification decision: ${String(decision)}`);
      err.statusCode = 400;
      throw err;
    }
    const employer = db.prepare(`SELECT * FROM employer_profiles WHERE id = ?`).get(employerId);
    if (!employer) {
      const err = new Error('Employer profile not found.');
      err.statusCode = 404;
      throw err;
    }
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE employer_profiles
        SET verification_status = ?,
            verified_by = CASE WHEN ? = 'verified' THEN ? ELSE NULL END,
            verified_at = CASE WHEN ? = 'verified' THEN ? ELSE NULL END,
            updated_at = ?
        WHERE id = ?
      `).run(decision, decision, adminUserId, decision, nowIso, nowIso, employerId);

      db.prepare(`
        INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
        VALUES (?, 'review_employer_verification', 'employer_profile', ?, ?, ?)
      `).run(adminUserId, employerId, JSON.stringify({ decision, notes }), nowIso);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return db.prepare(`SELECT * FROM employer_profiles WHERE id = ?`).get(employerId);
  }

  function adminReviewBulkBatch({ adminUserId, batchId, decision, now = new Date() }) {
    if (!['approved', 'rejected'].includes(decision)) {
      const err = new Error('Bulk batch decision must be approved or rejected.');
      err.statusCode = 400;
      throw err;
    }
    const batch = db.prepare(`SELECT * FROM employer_bulk_batches WHERE id = ?`).get(batchId);
    if (!batch) {
      const err = new Error('Bulk batch not found.');
      err.statusCode = 404;
      throw err;
    }
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const targetVacancyStatus = decision === 'approved' ? 'published' : 'rejected';

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE employer_bulk_batches
        SET status = ?, reviewed_by = ?, reviewed_at = ?
        WHERE id = ?
      `).run(decision, adminUserId, nowIso, batchId);

      db.prepare(`
        UPDATE employer_vacancies
        SET status = ?, updated_at = ?
        WHERE bulk_batch_id = ? AND status = 'pending_approval'
      `).run(targetVacancyStatus, nowIso, batchId);

      db.prepare(`
        INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
        VALUES (?, 'review_bulk_batch', 'employer_bulk_batch', ?, ?, ?)
      `).run(adminUserId, batchId, JSON.stringify({ decision }), nowIso);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return db.prepare(`SELECT * FROM employer_bulk_batches WHERE id = ?`).get(batchId);
  }

  function adminReviewVacancy({ adminUserId, vacancyId, status, now = new Date() }) {
    if (!['published', 'rejected', 'closed'].includes(status)) {
      const err = new Error('Vacancy review status must be published, rejected, or closed.');
      err.statusCode = 400;
      throw err;
    }
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    db.prepare(`UPDATE employer_vacancies SET status = ?, updated_at = ? WHERE id = ?`).run(
      status,
      nowIso,
      vacancyId
    );
    db.prepare(`
      INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
      VALUES (?, 'review_vacancy', 'employer_vacancy', ?, ?, ?)
    `).run(adminUserId, vacancyId, JSON.stringify({ status }), nowIso);
    return db.prepare(`SELECT * FROM employer_vacancies WHERE id = ?`).get(vacancyId);
  }

  return {
    getEmployerByOwner,
    upsertEmployerProfile,
    requestEmployerVerification,
    createVacancy,
    bulkImportVacanciesCsv,
    applyToVacancy,
    getEmployerDashboard,
    getApplicantForEmployer,
    updateApplicationStatus,
    listPromotionPricing,
    listPublicVacancies: (now = new Date()) => loadPublishedEmployerOpportunities(db, now),
    adminReviewEmployer,
    adminReviewBulkBatch,
    adminReviewVacancy,
  };
}
