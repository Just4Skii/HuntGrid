import {
  commitDailyAllowance,
  getJohannesburgDateKey,
  getUserRoleRecord,
  releaseDailyAllowance,
  reserveDailyAllowance,
  resolveUserEntitlements,
} from '../quotaService.mjs';
import { computeExplainableMatch, extractSkillsFromSignals } from '../../src/shared/huntEngine.mjs';
import { DeepSeekProvider } from './provider.mjs';

const MAX_INPUT_CHARS = 2400;
const MAX_HISTORY_TURNS = 6;
const MAX_CANDIDATES_FOR_RANKING = 15;

const ALLOWED_WORK_MODES = new Set([
  'remote',
  'remote-worldwide',
  'remote-country',
  'remote-region',
  'hybrid',
  'onsite',
  'any',
]);

const ALLOWED_COUNTRIES = new Set(['ZA', 'GB', 'US', 'CA', 'DE', 'AU', 'NL', 'REMOTE_WORLDWIDE']);

const ALLOWED_EMPLOYMENT_TYPES = new Set([
  'Job',
  'Internship',
  'Graduate Programme',
  'Learnership',
  'Bursary',
  'Scholarship',
  'Freelance',
  'Any',
]);

export function stripPiiFromText(text) {
  return String(text ?? '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email-redacted]')
    .replace(/\b\d{13}\b/g, '[id-redacted]')
    .replace(/(?:\+?\d{1,3}[\s-]?)?(?:\(?\d{2,4}\)?[\s-]?){2,3}\d{3,4}/g, '[phone-redacted]')
    .slice(0, MAX_INPUT_CHARS);
}

/**
 * Validates and normalizes structured job requirements extracted from user conversation.
 */
export function validateStructuredRequirements(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Structured job requirements must be a JSON object.');
  }

  const cleanStr = (v, maxLen = 120) =>
    typeof v === 'string' ? v.trim().slice(0, maxLen) : '';
  const cleanStrArray = (v, maxItems = 10, maxLen = 60) =>
    Array.isArray(v)
      ? Array.from(
          new Set(
            v
              .map((item) => cleanStr(item, maxLen))
              .filter(Boolean)
          )
        ).slice(0, maxItems)
      : [];
  const cleanNum = (v, min = 0, max = 50_000_000) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return Math.round(n);
  };

  const rawCountry = cleanStr(raw.countryCode, 20).toUpperCase();
  const countryCode = ALLOWED_COUNTRIES.has(rawCountry) ? rawCountry : null;

  const rawWorkMode = cleanStr(raw.workMode, 30).toLowerCase();
  const workMode = ALLOWED_WORK_MODES.has(rawWorkMode) ? rawWorkMode : 'any';

  const rawEmploymentType = cleanStr(raw.employmentType, 40);
  const employmentType = ALLOWED_EMPLOYMENT_TYPES.has(rawEmploymentType)
    ? rawEmploymentType
    : 'Any';

  const minSalaryZar = cleanNum(raw.minSalaryZar, 0, 5_000_000);
  const maxSalaryZar = cleanNum(raw.maxSalaryZar, 0, 5_000_000);

  return {
    jobTitle: cleanStr(raw.jobTitle, 100),
    alternativeTitles: cleanStrArray(raw.alternativeTitles, 6, 80),
    countryCode,
    location: cleanStr(raw.location, 80),
    workMode,
    minSalaryZar,
    maxSalaryZar:
      minSalaryZar !== null && maxSalaryZar !== null && maxSalaryZar < minSalaryZar
        ? minSalaryZar
        : maxSalaryZar,
    requiredSkills: cleanStrArray(raw.requiredSkills, 12, 50),
    preferredSkills: cleanStrArray(raw.preferredSkills, 10, 50),
    educationLevel: cleanStr(raw.educationLevel, 80),
    maxExperienceYears: cleanNum(raw.maxExperienceYears, 0, 40),
    employmentType,
    industry: cleanStr(raw.industry, 60),
    internshipOrGraduate: Boolean(raw.internshipOrGraduate),
    workAuthorization: cleanStr(raw.workAuthorization, 100),
  };
}

export class ModelRouter {
  constructor(db) {
    this.db = db;
  }

  getSettings() {
    const row = this.db
      .prepare(`SELECT * FROM ai_platform_settings WHERE id = 1`)
      .get();
    return {
      aiEnabled: (row?.ai_enabled ?? 1) === 1,
      defaultProvider: row?.default_provider ?? 'deepseek',
      lightweightModel:
        process.env.DEEPSEEK_LIGHTWEIGHT_MODEL ||
        row?.lightweight_model ||
        process.env.DEEPSEEK_MODEL ||
        'deepseek-chat',
      complexModel:
        process.env.DEEPSEEK_COMPLEX_MODEL ||
        row?.complex_model ||
        process.env.DEEPSEEK_MODEL ||
        'deepseek-chat',
      dailySpendCapZar: Number(row?.daily_spend_cap_zar ?? 500),
      monthlySpendCapZar: Number(row?.monthly_spend_cap_zar ?? 10000),
      inputCostPer1mZar: Number(row?.input_cost_per_1m_zar ?? 5.2),
      outputCostPer1mZar: Number(row?.output_cost_per_1m_zar ?? 20.8),
    };
  }

  selectModelForTask(taskType) {
    const settings = this.getSettings();
    const lightweightTasks = new Set([
      'extract-requirements',
      'categorize-skills',
      'normalize-location',
      'parse-salary',
      'extract-preferences',
    ]);
    return lightweightTasks.has(taskType)
      ? settings.lightweightModel
      : settings.complexModel;
  }
}

export class PromptBuilder {
  static summarizeHistory(history = []) {
    if (!Array.isArray(history) || history.length === 0) return [];
    const cleaned = history
      .filter(
        (m) =>
          m &&
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim().length > 0
      )
      .map((m) => ({
        role: m.role,
        content: stripPiiFromText(m.content).slice(0, 600),
      }));

    if (cleaned.length <= MAX_HISTORY_TURNS) {
      return cleaned;
    }
    const older = cleaned.slice(0, cleaned.length - MAX_HISTORY_TURNS);
    const recent = cleaned.slice(-MAX_HISTORY_TURNS);
    const summaryText = older
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 120)}`)
      .join(' | ')
      .slice(0, 700);
    return [
      {
        role: 'system',
        content: `Earlier conversation summary: ${summaryText}`,
      },
      ...recent,
    ];
  }

  static buildCareerAssistantMessages({ message, history, careerSummary }) {
    const systemPrompt = [
      'You are HuntGrid Career Assistant, a helpful, honest career guide built for South African and international job seekers.',
      'Rules:',
      '1. Clearly separate general career advice from real job availability.',
      '2. NEVER invent job listings, companies, salaries, closing dates, or application URLs.',
      '3. Give practical, concise, plain-English guidance covering skills, qualifications (including Matric/NQF/diplomas/trades/degrees), CV improvements, transferable skills, and interview prep.',
      '4. Do not imply that paying for a subscription improves hiring priority or guarantees a job.',
    ].join('\n');

    const messages = [{ role: 'system', content: systemPrompt }];
    if (careerSummary && typeof careerSummary === 'object') {
      const safeContext = {
        targetRoles: Array.isArray(careerSummary.targetRoles)
          ? careerSummary.targetRoles.slice(0, 5)
          : [],
        skills: Array.isArray(careerSummary.skills) ? careerSummary.skills.slice(0, 15) : [],
        experienceLevel: String(careerSummary.experienceLevel ?? 'unknown').slice(0, 40),
        qualification: stripPiiFromText(careerSummary.qualification ?? '').slice(0, 120),
        countryCode: String(careerSummary.countryCode ?? 'ZA').slice(0, 10),
      };
      messages.push({
        role: 'system',
        content: `Optional minimized profile context (no PII): ${JSON.stringify(safeContext)}`,
      });
    }
    messages.push(...PromptBuilder.summarizeHistory(history));
    messages.push({ role: 'user', content: stripPiiFromText(message) });
    return messages;
  }

  static buildRequirementExtractionMessages({ query, history }) {
    const systemPrompt = [
      'Extract structured job search requirements from the user request into strict JSON.',
      'Output ONLY a JSON object with keys:',
      '{"jobTitle":"","alternativeTitles":[],"countryCode":null,"location":"","workMode":"any","minSalaryZar":null,"maxSalaryZar":null,"requiredSkills":[],"preferredSkills":[],"educationLevel":"","maxExperienceYears":null,"employmentType":"Any","industry":"","internshipOrGraduate":false,"workAuthorization":""}',
      'Allowed countryCode values: "ZA","GB","US","CA","DE","AU","NL","REMOTE_WORLDWIDE", or null.',
      'Allowed workMode values: "remote","remote-worldwide","remote-country","remote-region","hybrid","onsite","any".',
      'Allowed employmentType values: "Job","Internship","Graduate Programme","Learnership","Bursary","Scholarship","Freelance","Any".',
      'Never invent facts not stated or strongly implied by the user.',
    ].join('\n');

    return [
      { role: 'system', content: systemPrompt },
      ...PromptBuilder.summarizeHistory(history).slice(-3),
      { role: 'user', content: stripPiiFromText(query) },
    ];
  }

  static buildRankingExplanationMessages({ requirements, candidates }) {
    const compactCandidates = candidates.slice(0, MAX_CANDIDATES_FOR_RANKING).map((c) => ({
      id: c.id,
      title: c.title,
      organization: c.organization,
      countryCode: c.countryCode,
      city: c.city,
      workMode: c.workMode,
      category: c.category,
      requiredSkills: (c.requiredSkills ?? []).slice(0, 8),
      listingStatus: c.listingStatus,
    }));

    return [
      {
        role: 'system',
        content: [
          'Rank and explain ONLY the provided real job candidates. NEVER invent job IDs, companies, salaries, or URLs.',
          'Return strict JSON: {"summary":"...", "rankings":[{"id":"<exact candidate id>","reason":"<1 concise sentence>"}]}',
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify({
          requirements,
          candidates: compactCandidates,
        }),
      },
    ];
  }
}

export class UsageMeteringService {
  constructor(db, router) {
    this.db = db;
    this.router = router;
  }

  estimateCostZar(inputTokens, outputTokens) {
    const s = this.router.getSettings();
    const inCost = (Number(inputTokens || 0) / 1_000_000) * s.inputCostPer1mZar;
    const outCost = (Number(outputTokens || 0) / 1_000_000) * s.outputCostPer1mZar;
    return Number((inCost + outCost).toFixed(6));
  }

  getSpendingSummary(now = new Date()) {
    const dateKey = getJohannesburgDateKey(now);
    const monthPrefix = dateKey.slice(0, 7); // YYYY-MM
    const dayStartIso = `${dateKey}T00:00:00.000Z`;
    const monthStartIso = `${monthPrefix}-01T00:00:00.000Z`;

    const daily = this.db
      .prepare(
        `SELECT COALESCE(SUM(estimated_cost_zar), 0) AS spend, COUNT(*) AS requests
         FROM ai_request_logs WHERE created_at >= ? AND status = 'succeeded'`
      )
      .get(dayStartIso);
    const monthly = this.db
      .prepare(
        `SELECT COALESCE(SUM(estimated_cost_zar), 0) AS spend, COUNT(*) AS requests
         FROM ai_request_logs WHERE created_at >= ? AND status = 'succeeded'`
      )
      .get(monthStartIso);

    const settings = this.router.getSettings();
    return {
      aiEnabled: settings.aiEnabled,
      dailySpendZar: Number(daily?.spend ?? 0),
      dailySpendCapZar: settings.dailySpendCapZar,
      monthlySpendZar: Number(monthly?.spend ?? 0),
      monthlySpendCapZar: settings.monthlySpendCapZar,
      dailyCapExceeded: Number(daily?.spend ?? 0) >= settings.dailySpendCapZar,
      monthlyCapExceeded: Number(monthly?.spend ?? 0) >= settings.monthlySpendCapZar,
    };
  }

  assertAiOperational(now = new Date()) {
    const summary = this.getSpendingSummary(now);
    if (!summary.aiEnabled) {
      const err = new Error(
        'Platform AI assistance is temporarily paused by the administrator. Ordinary job search remains fully available.'
      );
      err.code = 'AI_DISABLED_GLOBALLY';
      err.statusCode = 503;
      throw err;
    }
    if (summary.dailyCapExceeded || summary.monthlyCapExceeded) {
      const err = new Error(
        'Platform AI spending safety cap has been reached. Ordinary job search and manual filters remain unlimited.'
      );
      err.code = 'AI_SPEND_CAP_REACHED';
      err.statusCode = 503;
      throw err;
    }
  }

  recordLog({
    userId,
    provider,
    model,
    taskType,
    requestType,
    status,
    inputTokens = 0,
    outputTokens = 0,
    providerRequestId = null,
    latencyMs = null,
    errorCode = null,
    now = new Date(),
  }) {
    const estimatedCostZar = this.estimateCostZar(inputTokens, outputTokens);
    const createdAt = (now instanceof Date ? now : new Date(now)).toISOString();
    this.db
      .prepare(`
        INSERT INTO ai_request_logs (
          user_id, provider, model, task_type, request_type, status,
          input_tokens, output_tokens, estimated_cost_zar,
          provider_request_id, latency_ms, error_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        userId ?? null,
        provider,
        model,
        taskType,
        requestType,
        status,
        inputTokens,
        outputTokens,
        estimatedCostZar,
        providerRequestId,
        latencyMs,
        errorCode,
        createdAt
      );
    return { estimatedCostZar };
  }
}

/**
 * Loads real published employer vacancies from SQLite and converts them to the shared Opportunity format.
 */
export function loadPublishedEmployerOpportunities(db, now = new Date()) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const rows = db
    .prepare(`
      SELECT v.*, e.company_name, e.logo_url, e.verification_status, e.website
      FROM employer_vacancies v
      JOIN employer_profiles e ON e.id = v.employer_id
      WHERE v.status = 'published'
      ORDER BY v.is_featured DESC, v.is_urgent DESC, v.created_at DESC
    `)
    .all();

  return rows.map((row) => {
    const featuredActive =
      row.is_featured === 1 && (!row.featured_until || Date.parse(row.featured_until) > nowMs);
    const urgentActive =
      row.is_urgent === 1 && (!row.urgent_until || Date.parse(row.urgent_until) > nowMs);
    let requirements = [];
    try {
      requirements = JSON.parse(row.requirements_json || '[]');
    } catch {
      requirements = [];
    }
    const skills = extractSkillsFromSignals([row.title, row.description, ...requirements]);
    const postedDaysAgo = Math.max(
      0,
      Math.floor((nowMs - Date.parse(row.created_at)) / 86_400_000)
    );
    return {
      id: `emp-vac-${row.id}`,
      vacancyId: row.id,
      employerId: row.employer_id,
      title: row.title,
      organization: row.company_name,
      organizationLogoUrl: row.logo_url || null,
      category: row.category || 'Job',
      countryCode: row.country_code || 'ZA',
      countryName: row.country_code === 'ZA' ? 'South Africa' : row.country_code,
      region: row.region || null,
      city: row.city || null,
      workMode: row.work_mode || 'onsite',
      remoteEligibility:
        row.work_mode === 'remote-worldwide'
          ? ['Worldwide']
          : row.work_mode?.startsWith('remote')
          ? [row.country_code === 'ZA' ? 'South Africa' : row.country_code]
          : [],
      experienceLevel: 'unknown',
      disabilityFriendly: null,
      visaSponsorship: null,
      compensation: {
        minAmount: row.salary_min ?? null,
        maxAmount: row.salary_max ?? null,
        currency: row.salary_currency || 'ZAR',
        interval: row.salary_interval || 'monthly',
        rawText:
          row.salary_min || row.salary_max
            ? `${row.salary_currency || 'ZAR'} ${row.salary_min ?? ''}–${row.salary_max ?? ''} / ${row.salary_interval || 'monthly'}`
            : null,
        isDisclosed: Boolean(row.salary_min || row.salary_max),
      },
      postedAtIso: row.created_at,
      closingAtIso: null,
      postedDaysAgo,
      listingStatus: postedDaysAgo <= 3 ? 'new' : 'active',
      description: row.description,
      highlights: Array.isArray(requirements) ? requirements : [],
      requiredSkills: skills,
      qualifications: [],
      languages: ['English'],
      provenance: {
        sourceId: 'huntgrid-employer-direct',
        sourceName: 'HuntGrid Direct Employer',
        sourceCategory: 'employer-ats',
        accessStatus: 'live-api',
        listingUrl: row.application_url || row.website || `https://huntgrid.local/vacancies/${row.id}`,
        directApplyUrl: row.application_url || null,
        attributionLabel: featuredActive
          ? 'Sponsored · Verified HuntGrid Employer Listing'
          : 'HuntGrid Direct Employer Listing',
        attributionUrl: row.website || 'https://graffgrid.co.za/work/huntgrid/',
        fetchedAtIso: new Date(nowMs).toISOString(),
        postedAtIso: row.created_at,
        closingAtIso: null,
        rawExternalId: row.id,
        dedupeKey: `emp:${row.employer_id}:${row.dedupe_fingerprint}`,
        mergedFromSources: [],
      },
      trust: {
        tier: row.verification_status === 'verified' ? 'verified-official' : 'reputable-board',
        score: row.verification_status === 'verified' ? 92 : 74,
        signals:
          row.verification_status === 'verified'
            ? ['Independently verified employer on HuntGrid']
            : ['Submitted directly by employer (verification pending/unverified)'],
        warnings: [],
        isSuspicious: false,
        requiresManualVerification: row.verification_status !== 'verified',
        isSocialOrUnverifiedSource: false,
      },
      freshnessNotes: [],
      isUserSubmitted: false,
      isSponsored: featuredActive,
      isUrgent: urgentActive,
      employerVerified: row.verification_status === 'verified',
    };
  });
}

function normalizeCandidateRecords(records) {
  if (!Array.isArray(records)) return [];
  return records
    .filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        typeof item.title === 'string' &&
        typeof item.organization === 'string' &&
        item.provenance &&
        typeof item.provenance.listingUrl === 'string'
    )
    .slice(0, 200);
}

function filterAndScoreCandidates(candidates, reqs) {
  const titleTerms = [reqs.jobTitle, ...(reqs.alternativeTitles ?? [])]
    .map((t) => t.toLowerCase().trim())
    .filter(Boolean);

  const syntheticProfile = {
    skills: [...(reqs.requiredSkills ?? []), ...(reqs.preferredSkills ?? [])],
    targetRoles: [reqs.jobTitle, ...(reqs.alternativeTitles ?? [])].filter(Boolean),
    targetCountries: reqs.countryCode && reqs.countryCode !== 'REMOTE_WORLDWIDE' ? [reqs.countryCode] : [],
    targetWorkModes:
      reqs.workMode === 'remote'
        ? ['remote-worldwide', 'remote-country', 'remote-region']
        : reqs.workMode !== 'any'
        ? [reqs.workMode]
        : [],
    qualification: reqs.educationLevel || '',
    experienceLevel:
      reqs.internshipOrGraduate
        ? 'graduate-entry'
        : reqs.maxExperienceYears !== null && reqs.maxExperienceYears <= 2
        ? 'junior-1-2'
        : 'unknown',
    languages: ['English'],
  };

  const scored = [];
  for (const opp of candidates) {
    // Hard deterministic filters
    if (reqs.countryCode && reqs.countryCode !== 'REMOTE_WORLDWIDE') {
      const countryMatch =
        opp.countryCode === reqs.countryCode ||
        (opp.workMode === 'remote-worldwide' &&
          (reqs.workMode === 'remote' ||
            reqs.workMode === 'remote-worldwide' ||
            reqs.workMode === 'any')) ||
        (Array.isArray(opp.remoteEligibility) &&
          opp.remoteEligibility.some((e) =>
            String(e).toLowerCase().includes(reqs.countryCode === 'ZA' ? 'south africa' : reqs.countryCode.toLowerCase())
          ));
      if (!countryMatch) continue;
    }

    if (reqs.workMode && reqs.workMode !== 'any') {
      const isRemote = String(opp.workMode ?? '').startsWith('remote');
      if (reqs.workMode === 'remote' && !isRemote) continue;
      if (reqs.workMode !== 'remote' && opp.workMode !== reqs.workMode) continue;
    }

    if (reqs.employmentType && reqs.employmentType !== 'Any') {
      if (String(opp.category ?? '').toLowerCase() !== reqs.employmentType.toLowerCase()) {
        continue;
      }
    }

    if (reqs.location) {
      const locLower = reqs.location.toLowerCase();
      const hay = `${opp.city ?? ''} ${opp.region ?? ''} ${opp.countryName ?? ''} ${opp.description ?? ''}`.toLowerCase();
      if (!hay.includes(locLower) && opp.workMode !== 'remote-worldwide') {
        continue;
      }
    }

    if (reqs.minSalaryZar && opp.compensation?.isDisclosed && opp.compensation?.currency === 'ZAR') {
      const maxOffer = opp.compensation.maxAmount ?? opp.compensation.minAmount ?? 0;
      const monthlyApprox =
        opp.compensation.interval === 'annual' ? maxOffer / 12 : maxOffer;
      if (monthlyApprox > 0 && monthlyApprox < reqs.minSalaryZar * 0.85) {
        continue;
      }
    }

    const match = computeExplainableMatch(opp, syntheticProfile);
    let score = match.totalScore;
    const hay = `${opp.title} ${opp.description ?? ''} ${(opp.requiredSkills ?? []).join(' ')}`.toLowerCase();
    if (titleTerms.some((t) => hay.includes(t))) {
      score += 18;
    }
    if (opp.listingStatus === 'expired' || opp.listingStatus === 'removed') {
      score -= 40;
    } else if (opp.listingStatus === 'stale') {
      score -= 15;
    }
    if (opp.isSponsored) {
      score += 2;
    }

    scored.push({
      opportunity: opp,
      score: Math.min(100, Math.max(0, Math.round(score))),
      deterministicReasons: match.reasons ?? [],
    });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES_FOR_RANKING);
}

export function createAIService(store, options = {}) {
  const { db } = store;
  const provider = options.provider ?? new DeepSeekProvider(options.deepseekOptions ?? {});
  const router = new ModelRouter(db);
  const metering = new UsageMeteringService(db, router);

  async function runCareerAssistantChat({
    userId,
    message,
    history = [],
    careerSummary = null,
    now = new Date(),
  }) {
    const roleRec = getUserRoleRecord(db, userId);
    if (roleRec.suspended) {
      const err = new Error('Your account is currently suspended.');
      err.statusCode = 403;
      err.code = 'ACCOUNT_SUSPENDED';
      throw err;
    }

    const cleanMessage = String(message ?? '').trim();
    if (!cleanMessage) {
      const err = new Error('Message is required.');
      err.statusCode = 400;
      throw err;
    }

    metering.assertAiOperational(now);

    const reservation = reserveDailyAllowance(db, userId, 'chat', now);
    if (!reservation.allowed) {
      return {
        ok: false,
        statusCode: 429,
        code: reservation.code,
        error: reservation.message,
        entitlements: reservation.entitlements,
      };
    }

    const model = router.selectModelForTask('career-chat');
    try {
      const messages = PromptBuilder.buildCareerAssistantMessages({
        message: cleanMessage,
        history,
        careerSummary,
      });
      const result = await provider.complete({
        messages,
        model,
        maxTokens: 700,
        temperature: 0.35,
      });

      commitDailyAllowance(db, reservation.reservationId, now);
      const { estimatedCostZar } = metering.recordLog({
        userId,
        provider: result.provider,
        model: result.model,
        taskType: 'career-chat',
        requestType: 'chat',
        status: 'succeeded',
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        providerRequestId: result.providerRequestId,
        latencyMs: result.latencyMs,
        now,
      });

      return {
        ok: true,
        statusCode: 200,
        reply: result.content,
        provider: result.provider,
        model: result.model,
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          estimatedCostZar,
        },
        entitlements: resolveUserEntitlements(db, userId, now),
        privacyNotice:
          'Processed via HuntGrid server-side AI (DeepSeek). Minimized prompt only; full CVs and student verification files are never transmitted.',
      };
    } catch (err) {
      // Failed provider/system requests NEVER consume user allowances
      releaseDailyAllowance(db, reservation.reservationId, now);
      metering.recordLog({
        userId,
        provider: provider.name,
        model,
        taskType: 'career-chat',
        requestType: 'chat',
        status: err?.code === 'PROVIDER_RATE_LIMITED' ? 'rate_limited' : 'failed',
        errorCode: err?.code || 'PROVIDER_ERROR',
        now,
      });
      return {
        ok: false,
        statusCode: err?.statusCode || 502,
        code: err?.code || 'PROVIDER_ERROR',
        error: err instanceof Error ? err.message : 'AI assistant request failed.',
        allowanceCharged: false,
        entitlements: resolveUserEntitlements(db, userId, now),
      };
    }
  }

  /**
   * End-to-end grounded AI Job Search:
   * 1. Atomically reserves strictly 1 'search' allowance (never more, even with internal calls).
   * 2. Extracts & validates structured JSON job requirements.
   * 3. Searches ONLY real HuntGrid DB vacancies + verified connected candidate records.
   * 4. Optionally asks AI to explain top candidate rankings, rejecting any hallucinated IDs.
   * 5. Releases the reservation on failure so failed searches never cost quota.
   */
  async function runAiJobSearch({
    userId,
    query,
    history = [],
    candidateListings = [],
    explainRankings = true,
    now = new Date(),
  }) {
    const roleRec = getUserRoleRecord(db, userId);
    if (roleRec.suspended) {
      const err = new Error('Your account is currently suspended.');
      err.statusCode = 403;
      err.code = 'ACCOUNT_SUSPENDED';
      throw err;
    }

    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) {
      const err = new Error('Search query is required.');
      err.statusCode = 400;
      throw err;
    }

    metering.assertAiOperational(now);

    const reservation = reserveDailyAllowance(db, userId, 'search', now);
    if (!reservation.allowed) {
      return {
        ok: false,
        statusCode: 429,
        code: reservation.code,
        error: reservation.message,
        entitlements: reservation.entitlements,
      };
    }

    const extractionModel = router.selectModelForTask('extract-requirements');
    const rankingModel = router.selectModelForTask('job-suitability');

    try {
      // Step 1: Extract structured requirements via lightweight model (internal call, no extra quota)
      const extractionRes = await provider.complete({
        messages: PromptBuilder.buildRequirementExtractionMessages({
          query: cleanQuery,
          history,
        }),
        model: extractionModel,
        maxTokens: 450,
        temperature: 0.1,
        jsonMode: true,
      });

      metering.recordLog({
        userId,
        provider: extractionRes.provider,
        model: extractionRes.model,
        taskType: 'extract-requirements',
        requestType: 'search',
        status: 'succeeded',
        inputTokens: extractionRes.inputTokens,
        outputTokens: extractionRes.outputTokens,
        providerRequestId: extractionRes.providerRequestId,
        latencyMs: extractionRes.latencyMs,
        now,
      });

      let parsedJson;
      try {
        const cleaned = extractionRes.content
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        parsedJson = JSON.parse(cleaned);
      } catch {
        const err = new Error('AI returned malformed JSON while extracting job requirements.');
        err.code = 'INVALID_STRUCTURED_OUTPUT';
        err.statusCode = 502;
        throw err;
      }

      const requirements = validateStructuredRequirements(parsedJson);

      // Step 2: Build REAL candidate pool (DB published vacancies + verified supplied live listings)
      const dbVacancies = loadPublishedEmployerOpportunities(db, now);
      const liveRecords = normalizeCandidateRecords(candidateListings);
      const realById = new Map();
      for (const item of [...dbVacancies, ...liveRecords]) {
        if (!realById.has(item.id)) {
          realById.set(item.id, item);
        }
      }

      const filtered = filterAndScoreCandidates(Array.from(realById.values()), requirements);

      // Step 3: Optional AI ranking explanation (strictly grounded to real candidate IDs)
      let rankingSummary =
        filtered.length > 0
          ? `Found ${filtered.length} real matching opportunities from HuntGrid sources.`
          : 'No real opportunities currently match all extracted constraints. Try broadening your location, salary, or work mode.';
      const aiReasonsById = new Map();

      if (explainRankings && filtered.length > 0) {
        try {
          const rankRes = await provider.complete({
            messages: PromptBuilder.buildRankingExplanationMessages({
              requirements,
              candidates: filtered.map((f) => f.opportunity),
            }),
            model: rankingModel,
            maxTokens: 550,
            temperature: 0.2,
            jsonMode: true,
          });
          metering.recordLog({
            userId,
            provider: rankRes.provider,
            model: rankRes.model,
            taskType: 'job-suitability',
            requestType: 'internal',
            status: 'succeeded',
            inputTokens: rankRes.inputTokens,
            outputTokens: rankRes.outputTokens,
            providerRequestId: rankRes.providerRequestId,
            latencyMs: rankRes.latencyMs,
            now,
          });
          const cleanedRank = rankRes.content
            .replace(/^```json\s*/i, '')
            .replace(/^```\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
          const rankJson = JSON.parse(cleanedRank);
          if (typeof rankJson?.summary === 'string' && rankJson.summary.trim()) {
            rankingSummary = rankJson.summary.trim();
          }
          if (Array.isArray(rankJson?.rankings)) {
            for (const entry of rankJson.rankings) {
              // Strictly ignore any ID not present in the real candidate set (anti-hallucination guard!)
              if (
                entry &&
                typeof entry.id === 'string' &&
                realById.has(entry.id) &&
                typeof entry.reason === 'string'
              ) {
                aiReasonsById.set(entry.id, entry.reason.trim().slice(0, 240));
              }
            }
          }
        } catch {
          // Non-fatal: deterministic match reasons remain intact
        }
      }

      // Commit strictly 1 AI search allowance
      commitDailyAllowance(db, reservation.reservationId, now);

      const results = filtered.map((item) => ({
        opportunity: item.opportunity,
        matchScore: item.score,
        matchReasons: aiReasonsById.has(item.opportunity.id)
          ? [aiReasonsById.get(item.opportunity.id), ...item.deterministicReasons.slice(0, 2)]
          : item.deterministicReasons,
        freshnessStatus: item.opportunity.listingStatus ?? 'active',
        sourceAttribution: item.opportunity.provenance?.attributionLabel ?? item.opportunity.provenance?.sourceName ?? 'Verified source',
        applyUrl:
          item.opportunity.provenance?.directApplyUrl ?? item.opportunity.provenance?.listingUrl,
      }));

      return {
        ok: true,
        statusCode: 200,
        requirements,
        summary: rankingSummary,
        totalRealCandidatesEvaluated: realById.size,
        results,
        entitlements: resolveUserEntitlements(db, userId, now),
      };
    } catch (err) {
      releaseDailyAllowance(db, reservation.reservationId, now);
      metering.recordLog({
        userId,
        provider: provider.name,
        model: extractionModel,
        taskType: 'extract-requirements',
        requestType: 'search',
        status: err?.code === 'PROVIDER_RATE_LIMITED' ? 'rate_limited' : 'failed',
        errorCode: err?.code || 'PROVIDER_ERROR',
        now,
      });
      return {
        ok: false,
        statusCode: err?.statusCode || 502,
        code: err?.code || 'PROVIDER_ERROR',
        error: err instanceof Error ? err.message : 'AI job search failed.',
        allowanceCharged: false,
        entitlements: resolveUserEntitlements(db, userId, now),
      };
    }
  }

  return {
    provider,
    router,
    metering,
    runCareerAssistantChat,
    runAiJobSearch,
    getHealth() {
      return {
        ...provider.getHealthSnapshot(),
        spending: metering.getSpendingSummary(),
        routing: router.getSettings(),
      };
    },
  };
}
