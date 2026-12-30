import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createHuntGridStore } from './vault.mjs';
import { createAuthService } from './auth.mjs';
import {
  ALLOWLISTED_PROXY_SOURCES,
  PROHIBITED_PROXY_SOURCES,
  fetchAllowlistedSource,
  listPersistedSourceHealth,
} from './proxy.mjs';
import { createDailyHuntScheduler } from './scheduler.mjs';
import {
  getUserRoleRecord,
  resolveUserEntitlements,
} from './quotaService.mjs';
import { createAIService } from './ai/service.mjs';
import { createBillingService } from './billingService.mjs';
import { createStudentVerificationService } from './studentVerificationService.mjs';
import { createEmployerService } from './employerService.mjs';
import { createPartnerService } from './partnerService.mjs';
import { createAdminService } from './adminService.mjs';

const DEFAULT_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function resolveCorsOrigin(req, options) {
  const origin = String(req.headers?.origin ?? '').trim();
  const isProd =
    String(options.nodeEnv ?? process.env.NODE_ENV ?? '').toLowerCase() === 'production';
  const configuredEnv = options.allowedOrigins ?? process.env.HUNTGRID_ALLOWED_ORIGINS ?? '';
  const allowedList = configuredEnv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (isProd) {
    if (!origin || allowedList.length === 0) return null;
    return allowedList.includes(origin) ? origin : null;
  }

  if (allowedList.length > 0) {
    if (!origin) return null;
    return allowedList.includes(origin) ? origin : null;
  }

  if (!origin) return '*';
  if (DEFAULT_DEV_ORIGIN_RE.test(origin)) return origin;
  return null;
}

function buildCorsHeaders(req, options) {
  const allowedOrigin = resolveCorsOrigin(req, options);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-paystack-signature',
    Vary: 'Origin',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
  }
  return { headers, originRejected: Boolean(req.headers?.origin && !allowedOrigin) };
}

function sendJson(req, res, statusCode, payload, options) {
  const { headers } = buildCorsHeaders(req, options);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

async function readRawBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      const err = new Error(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  const rawBuf = await readRawBody(req, maxBytes);
  const raw = rawBuf.toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function createHuntGridServer(options = {}) {
  const store = createHuntGridStore({
    dbPath: options.dbPath,
    masterSecret: options.masterSecret,
    nodeEnv: options.nodeEnv,
  });
  const auth = createAuthService(store, {
    supabaseJwtSecret: options.supabaseJwtSecret,
  });
  const scheduler = createDailyHuntScheduler(store, {
    fetchImpl: options.fetchImpl,
    tickIntervalMs: options.schedulerIntervalMs ?? 60_000,
  });
  const aiService = createAIService(store, {
    provider: options.aiProvider,
    deepseekOptions: {
      ...(options.deepseekOptions ?? {}),
      fetchImpl: options.aiFetchImpl ?? options.fetchImpl,
    },
  });
  const billingService = createBillingService(store, {
    paystackOptions: options.paystackOptions,
    fetchImpl: options.paystackFetchImpl ?? options.fetchImpl,
  });
  const studentService = createStudentVerificationService(store);
  const employerService = createEmployerService(store);
  const partnerService = createPartnerService(store);
  const adminService = createAdminService(store);

  // In-memory sliding-window rate limiter to protect auth, AI, posting & proxy endpoints
  const rateBuckets = new Map();
  function checkRateLimit(req, bucketName, maxRequests, windowMs, identityOverride = null) {
    const ip =
      identityOverride ||
      String(req.headers['x-forwarded-for'] ?? '')
        .split(',')[0]
        .trim() ||
      req.socket?.remoteAddress ||
      'unknown';
    const key = `${bucketName}:${ip}`;
    const now = Date.now();
    const cutoff = now - windowMs;
    const recent = (rateBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      rateBuckets.set(key, recent);
      return { allowed: false, retryAfterSec };
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    return { allowed: true, retryAfterSec: 0 };
  }

  if (options.startBackgroundScheduler !== false) {
    scheduler.start();
  }

  const server = http.createServer(async (req, res) => {
    if (!req.url || !req.method) {
      sendJson(req, res, 400, { ok: false, error: 'Malformed HTTP request' }, options);
      return;
    }

    const { headers: corsHeaders, originRejected } = buildCorsHeaders(req, options);

    if (req.method === 'OPTIONS') {
      if (originRejected) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
        res.end(JSON.stringify({ ok: false, error: 'CORS origin not allowed' }));
        return;
      }
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (originRejected) {
      sendJson(req, res, 403, { ok: false, error: 'CORS origin not allowed' }, options);
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      /* -------------------------- Public Health --------------------------- */
      if (req.method === 'GET' && pathname === '/api/health') {
        const persistedHealth = listPersistedSourceHealth(store);
        const paystackCfg = billingService.getConfig();
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            service: 'huntgrid-server',
            version: '2.1.0',
            mode: 'local-node-sqlite',
            authRequiredForPrivateRoutes: true,
            scheduler: {
              running: scheduler.isRunning(),
              activeSchedulesCount: scheduler.getActiveSchedulesCount(),
              tickIntervalMs: scheduler.tickIntervalMs,
            },
            vault: {
              encryption: 'aes-256-gcm',
              keyDerivation: 'scrypt',
            },
            platformAi: {
              provider: aiService.provider.name,
              configured: aiService.provider.isConfigured(),
              enabled: aiService.router.getSettings().aiEnabled,
            },
            payments: {
              provider: 'paystack',
              configured: paystackCfg.configured,
              mode: paystackCfg.mode,
              currency: 'ZAR',
            },
            proxy: {
              allowlistedSourceCount: ALLOWLISTED_PROXY_SOURCES.length,
              allowlistedSources: ALLOWLISTED_PROXY_SOURCES,
              prohibitedSources: PROHIBITED_PROXY_SOURCES,
            },
            sourceHealthSummary: {
              trackedCount: persistedHealth.length,
              operationalCount: persistedHealth.filter((h) => h.status === 'ok').length,
              degradedOrFailedCount: persistedHealth.filter(
                (h) => h.status === 'degraded' || h.status === 'failed'
              ).length,
            },
          },
          options
        );
        return;
      }

      /* ---------------------- Public Catalog Routes ----------------------- */
      if (req.method === 'GET' && pathname === '/api/plans') {
        const paystackCfg = billingService.getConfig();
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            currency: 'ZAR',
            timezone: 'Africa/Johannesburg',
            paymentMode: paystackCfg.mode,
            plans: billingService.listPlans(),
          },
          options
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/api/employers/vacancies') {
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            items: employerService.listPublicVacancies(),
          },
          options
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/api/employers/promotion-pricing') {
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            currency: 'ZAR',
            packages: employerService.listPromotionPricing(),
          },
          options
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/api/partners') {
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            partners: partnerService.listPublicPartners(),
          },
          options
        );
        return;
      }

      const partnerClickMatch = pathname.match(/^\/api\/partners\/([^/]+)\/click$/);
      if (req.method === 'POST' && partnerClickMatch) {
        const maybeSession = auth.authenticateRequest(req);
        const body = await readJsonBody(req, 64 * 1024);
        const click = partnerService.recordReferralClick({
          partnerId: decodeURIComponent(partnerClickMatch[1]),
          userId: maybeSession?.userId ?? null,
          referrerPath: body.referrerPath ?? '',
        });
        sendJson(req, res, 200, { ok: true, ...click }, options);
        return;
      }

      /* ---------------------- Paystack Webhook (Raw) ---------------------- */
      if (req.method === 'POST' && pathname === '/api/billing/webhook/paystack') {
        const rawBody = await readRawBody(req, 1024 * 1024);
        const signatureHeader = String(req.headers['x-paystack-signature'] ?? '');
        const outcome = billingService.processPaystackWebhook({
          rawBody,
          signatureHeader,
        });
        sendJson(req, res, outcome.statusCode, outcome, options);
        return;
      }

      /* ---------------------- Public Auth Routes -------------------------- */
      if (req.method === 'POST' && pathname === '/api/auth/register') {
        const rl = checkRateLimit(req, 'auth', 20, 15 * 60 * 1000);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Too many requests. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 64 * 1024);
        try {
          const result = auth.registerUser(body);
          const roleRec = getUserRoleRecord(store.db, result.user.userId, result.user.email);
          sendJson(
            req,
            res,
            201,
            {
              ok: true,
              ...result,
              role: roleRec.role,
              entitlements: resolveUserEntitlements(store.db, result.user.userId),
            },
            options
          );
        } catch (err) {
          sendJson(
            req,
            res,
            err?.statusCode ?? 400,
            { ok: false, error: err instanceof Error ? err.message : 'Registration failed' },
            options
          );
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const rl = checkRateLimit(req, 'auth', 20, 15 * 60 * 1000);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Too many login attempts. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 64 * 1024);
        try {
          const result = auth.loginUser(body);
          const roleRec = getUserRoleRecord(store.db, result.user.userId, result.user.email);
          if (roleRec.suspended) {
            auth.logoutToken(result.token);
            sendJson(
              req,
              res,
              403,
              { ok: false, error: 'Account is suspended. Contact HuntGrid support.' },
              options
            );
            return;
          }
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              ...result,
              role: roleRec.role,
              entitlements: resolveUserEntitlements(store.db, result.user.userId),
            },
            options
          );
        } catch (err) {
          sendJson(
            req,
            res,
            err?.statusCode ?? 401,
            { ok: false, error: err instanceof Error ? err.message : 'Login failed' },
            options
          );
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const session = auth.authenticateRequest(req);
        if (session?.token) {
          auth.logoutToken(session.token);
        }
        sendJson(req, res, 200, { ok: true }, options);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const session = auth.authenticateRequest(req);
        if (!session) {
          sendJson(req, res, 401, { ok: false, error: 'Authentication required' }, options);
          return;
        }
        const roleRec = getUserRoleRecord(store.db, session.userId, session.email);
        if (roleRec.suspended) {
          sendJson(req, res, 403, { ok: false, error: 'Account is suspended.' }, options);
          return;
        }
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            user: {
              userId: session.userId,
              email: session.email,
              displayName: session.displayName,
              authProvider: session.authProvider,
              role: roleRec.role,
            },
            entitlements: resolveUserEntitlements(store.db, session.userId),
          },
          options
        );
        return;
      }

      /* -------------------- Public Allowlisted Proxy ---------------------- */
      if (req.method === 'GET' && pathname === '/api/sources/fetch') {
        const rl = checkRateLimit(req, 'sources-fetch', 120, 60 * 1000);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Source fetch rate limit exceeded. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const sourceId = url.searchParams.get('sourceId');
        const token = url.searchParams.get('token');
        const bypassCache = url.searchParams.get('refresh') === 'true';
        const result = await fetchAllowlistedSource({
          sourceId,
          token,
          store,
          bypassCache,
          fetchImpl: options.fetchImpl,
          cacheTtlMs: options.cacheTtlMs,
          retryBaseMs: options.retryBaseMs,
        });
        sendJson(req, res, result.status, result.body, options);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sources/health') {
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            sources: listPersistedSourceHealth(store),
          },
          options
        );
        return;
      }

      /* ---------------- Authenticated Private Routes ---------------------- */
      const session = auth.authenticateRequest(req);
      if (!session) {
        sendJson(
          req,
          res,
          401,
          {
            ok: false,
            error: 'Authentication required for AI, subscriptions, employer, vault, and account actions.',
          },
          options
        );
        return;
      }

      const userId = session.userId;
      const roleRec = getUserRoleRecord(store.db, userId, session.email);
      if (roleRec.suspended) {
        sendJson(
          req,
          res,
          403,
          { ok: false, error: 'Your account is suspended. Contact HuntGrid support.' },
          options
        );
        return;
      }

      /* ------------------- Platform AI & Metering Routes ------------------ */
      if (req.method === 'GET' && pathname === '/api/ai/entitlements') {
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            entitlements: resolveUserEntitlements(store.db, userId),
            provider: {
              name: aiService.provider.name,
              configured: aiService.provider.isConfigured(),
              enabled: aiService.router.getSettings().aiEnabled,
            },
          },
          options
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ai/chat') {
        const rl = checkRateLimit(req, 'ai-chat', 30, 60 * 1000, userId);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Rate limit reached. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 256 * 1024);
        const result = await aiService.runCareerAssistantChat({
          userId,
          message: body.message,
          history: body.history,
          careerSummary: body.careerSummary,
        });
        sendJson(req, res, result.statusCode, result, options);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ai/search') {
        const rl = checkRateLimit(req, 'ai-search', 20, 60 * 1000, userId);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Rate limit reached. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 1024 * 1024);
        const result = await aiService.runAiJobSearch({
          userId,
          query: body.query,
          history: body.history,
          candidateListings: body.candidateListings,
          explainRankings: body.explainRankings !== false,
        });
        sendJson(req, res, result.statusCode, result, options);
        return;
      }

      /* ----------------- Subscription & Billing Routes -------------------- */
      if (req.method === 'GET' && pathname === '/api/subscription') {
        const cfg = billingService.getConfig();
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            entitlements: resolveUserEntitlements(store.db, userId),
            paymentConfig: {
              provider: 'paystack',
              configured: cfg.configured,
              mode: cfg.mode,
              currency: 'ZAR',
            },
            payments: billingService.listUserPayments(userId),
          },
          options
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/billing/checkout') {
        const body = await readJsonBody(req, 64 * 1024);
        const outcome = await billingService.initializeSubscriptionCheckout({
          userId,
          email: session.email,
          planCode: body.planCode,
        });
        sendJson(req, res, outcome.statusCode, outcome, options);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/subscription/cancel') {
        const outcome = billingService.cancelSubscription({ userId });
        sendJson(req, res, outcome.statusCode, outcome, options);
        return;
      }

      /* ------------------- Student Verification Routes -------------------- */
      if (req.method === 'GET' && pathname === '/api/student/verification') {
        sendJson(
          req,
          res,
          200,
          { ok: true, ...studentService.getUserVerificationStatus(userId) },
          options
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/student/verification') {
        const rl = checkRateLimit(req, 'student-verify', 10, 15 * 60 * 1000, userId);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Too many submissions. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 8 * 1024 * 1024);
        const status = studentService.submitVerification({
          userId,
          institutionName: body.institutionName,
          studentNumber: body.studentNumber,
          institutionEmail: body.institutionEmail,
          evidenceType: body.evidenceType,
          fileName: body.fileName,
          mimeType: body.mimeType,
          fileBase64: body.fileBase64,
        });
        sendJson(req, res, 201, { ok: true, ...status }, options);
        return;
      }

      if (req.method === 'DELETE' && pathname === '/api/student/verification/document') {
        const result = studentService.deleteUserDocument(userId);
        sendJson(req, res, 200, result, options);
        return;
      }

      const studentDocMatch = pathname.match(/^\/api\/student\/verification\/([^/]+)\/document$/);
      if (req.method === 'GET' && studentDocMatch) {
        const access = studentService.canAccessDocument({
          requesterUserId: userId,
          requesterRole: roleRec.role,
          verificationId: decodeURIComponent(studentDocMatch[1]),
        });
        if (!access.allowed) {
          sendJson(req, res, access.statusCode, { ok: false, error: access.error }, options);
          return;
        }
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            verificationId: access.row.id,
            fileName: access.row.file_name,
            mimeType: access.row.mime_type,
            storedPrivately: Boolean(access.row.storage_path),
          },
          options
        );
        return;
      }

      /* -------------------- Employer Portal Routes ------------------------ */
      if (req.method === 'GET' && pathname === '/api/employer/dashboard') {
        sendJson(
          req,
          res,
          200,
          { ok: true, ...employerService.getEmployerDashboard(userId) },
          options
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/employer/profile') {
        const body = await readJsonBody(req, 128 * 1024);
        const profile = employerService.upsertEmployerProfile({ userId, payload: body });
        sendJson(req, res, 200, { ok: true, profile }, options);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/employer/verification/request') {
        const body = await readJsonBody(req, 64 * 1024);
        const profile = employerService.requestEmployerVerification({
          userId,
          evidenceNotes: body.evidenceNotes,
        });
        sendJson(req, res, 200, { ok: true, profile }, options);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/employer/vacancies') {
        const rl = checkRateLimit(req, 'employer-post', 30, 15 * 60 * 1000, userId);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Posting rate limit exceeded. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 256 * 1024);
        const vacancy = employerService.createVacancy({ userId, payload: body });
        sendJson(req, res, 201, { ok: true, vacancy }, options);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/employer/vacancies/bulk-csv') {
        const rl = checkRateLimit(req, 'employer-bulk', 10, 15 * 60 * 1000, userId);
        if (!rl.allowed) {
          sendJson(
            req,
            res,
            429,
            { ok: false, error: `Bulk upload rate limit exceeded. Retry in ${rl.retryAfterSec}s.` },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const report = employerService.bulkImportVacanciesCsv({
          userId,
          csvText: body.csvText,
        });
        sendJson(req, res, 201, { ok: true, ...report }, options);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/employer/promotions/checkout') {
        const employer = employerService.getEmployerByOwner(userId);
        if (!employer) {
          sendJson(
            req,
            res,
            400,
            { ok: false, error: 'Create an employer profile first.' },
            options
          );
          return;
        }
        const body = await readJsonBody(req, 64 * 1024);
        const outcome = await billingService.initializePromotionCheckout({
          userId,
          email: session.email,
          employerId: employer.id,
          vacancyId: body.vacancyId,
          promotionType: body.promotionType,
        });
        sendJson(req, res, outcome.statusCode, outcome, options);
        return;
      }

      const employerAppMatch = pathname.match(/^\/api\/employer\/applications\/([^/]+)$/);
      if (employerAppMatch) {
        const applicationId = decodeURIComponent(employerAppMatch[1]);
        if (req.method === 'GET') {
          const app = employerService.getApplicantForEmployer({ userId, applicationId });
          sendJson(req, res, 200, { ok: true, application: app }, options);
          return;
        }
        if (req.method === 'PUT') {
          const body = await readJsonBody(req, 64 * 1024);
          const updated = employerService.updateApplicationStatus({
            userId,
            applicationId,
            status: body.status,
            employerNotes: body.employerNotes,
          });
          sendJson(req, res, 200, { ok: true, application: updated }, options);
          return;
        }
      }

      const applyVacancyMatch = pathname.match(/^\/api\/vacancies\/([^/]+)\/apply$/);
      if (req.method === 'POST' && applyVacancyMatch) {
        const body = await readJsonBody(req, 256 * 1024);
        const app = employerService.applyToVacancy({
          applicantUserId: userId,
          vacancyId: decodeURIComponent(applyVacancyMatch[1]),
          applicantName: body.applicantName || session.displayName,
          applicantEmail: body.applicantEmail || session.email,
          coverNote: body.coverNote,
          cvConsentGranted: body.cvConsentGranted === true,
          profileSnapshot: body.profileSnapshot,
        });
        sendJson(req, res, 201, { ok: true, application: app }, options);
        return;
      }

      /* ---------------------- Admin-Only Routes --------------------------- */
      if (pathname.startsWith('/api/admin/')) {
        if (roleRec.role !== 'admin') {
          sendJson(
            req,
            res,
            403,
            { ok: false, error: 'Administrator privileges required.' },
            options
          );
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/analytics') {
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              analytics: adminService.getAnalytics(),
              aiHealth: aiService.getHealth(),
            },
            options
          );
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/queues') {
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              ...adminService.listReviewQueues(),
              studentVerifications: studentService.adminListVerifications(),
              partners: partnerService.adminGetPartnerReport(),
              plans: billingService.listPlans(),
              promotionPricing: employerService.listPromotionPricing(),
            },
            options
          );
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/student-verifications') {
          const statusFilter = url.searchParams.get('status') || 'all';
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              verifications: studentService.adminListVerifications(statusFilter),
            },
            options
          );
          return;
        }

        const reviewStudentMatch = pathname.match(
          /^\/api\/admin\/student-verifications\/([^/]+)\/review$/
        );
        if (req.method === 'POST' && reviewStudentMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const result = studentService.adminReviewVerification({
            adminUserId: userId,
            verificationId: decodeURIComponent(reviewStudentMatch[1]),
            decision: body.decision,
            reviewNotes: body.reviewNotes,
            deleteDocumentAfterReview: Boolean(body.deleteDocumentAfterReview),
          });
          sendJson(req, res, 200, { ok: true, ...result }, options);
          return;
        }

        const reviewEmployerMatch = pathname.match(/^\/api\/admin\/employers\/([^/]+)\/review$/);
        if (req.method === 'POST' && reviewEmployerMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const employer = employerService.adminReviewEmployer({
            adminUserId: userId,
            employerId: decodeURIComponent(reviewEmployerMatch[1]),
            decision: body.decision,
            notes: body.notes,
          });
          sendJson(req, res, 200, { ok: true, employer }, options);
          return;
        }

        const reviewVacancyMatch = pathname.match(/^\/api\/admin\/vacancies\/([^/]+)\/review$/);
        if (req.method === 'POST' && reviewVacancyMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const vacancy = employerService.adminReviewVacancy({
            adminUserId: userId,
            vacancyId: decodeURIComponent(reviewVacancyMatch[1]),
            status: body.status,
          });
          sendJson(req, res, 200, { ok: true, vacancy }, options);
          return;
        }

        const reviewBatchMatch = pathname.match(/^\/api\/admin\/bulk-batches\/([^/]+)\/review$/);
        if (req.method === 'POST' && reviewBatchMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const batch = employerService.adminReviewBulkBatch({
            adminUserId: userId,
            batchId: decodeURIComponent(reviewBatchMatch[1]),
            decision: body.decision,
          });
          sendJson(req, res, 200, { ok: true, batch }, options);
          return;
        }

        const planUpdateMatch = pathname.match(/^\/api\/admin\/plans\/([^/]+)$/);
        if (req.method === 'PUT' && planUpdateMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const plan = adminService.updateSubscriptionPlan({
            adminUserId: userId,
            planCode: decodeURIComponent(planUpdateMatch[1]),
            priceZarCents: body.priceZarCents,
            dailyChatLimit: body.dailyChatLimit,
            dailySearchLimit: body.dailySearchLimit,
            active: body.active !== false,
          });
          sendJson(req, res, 200, { ok: true, plan }, options);
          return;
        }

        const promoPriceMatch = pathname.match(/^\/api\/admin\/promotion-pricing\/([^/]+)$/);
        if (req.method === 'PUT' && promoPriceMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const pricing = adminService.updatePromotionPricing({
            adminUserId: userId,
            promotionType: decodeURIComponent(promoPriceMatch[1]),
            label: body.label,
            durationDays: body.durationDays,
            priceZarCents: body.priceZarCents,
            description: body.description,
            active: body.active !== false,
          });
          sendJson(req, res, 200, { ok: true, pricing }, options);
          return;
        }

        if (req.method === 'PUT' && pathname === '/api/admin/ai-settings') {
          const body = await readJsonBody(req, 64 * 1024);
          const settings = adminService.updatePlatformSettings({
            adminUserId: userId,
            patch: body,
          });
          sendJson(req, res, 200, { ok: true, settings }, options);
          return;
        }

        const suspendUserMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/suspend$/);
        if (req.method === 'POST' && suspendUserMatch) {
          const body = await readJsonBody(req, 64 * 1024);
          const result = adminService.suspendUser({
            adminUserId: userId,
            targetUserId: decodeURIComponent(suspendUserMatch[1]),
            suspended: Boolean(body.suspended),
            reason: body.reason,
          });
          sendJson(req, res, 200, { ok: true, ...result }, options);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/billing/refund') {
          const body = await readJsonBody(req, 64 * 1024);
          const result = billingService.adminRefundTransaction({
            adminUserId: userId,
            transactionId: body.transactionId,
            reason: body.reason,
          });
          sendJson(req, res, 200, result, options);
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/partners') {
          sendJson(
            req,
            res,
            200,
            { ok: true, partners: partnerService.adminGetPartnerReport() },
            options
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/partners') {
          const body = await readJsonBody(req, 64 * 1024);
          const partner = partnerService.adminUpsertPartner({
            adminUserId: userId,
            payload: body,
          });
          sendJson(req, res, 201, { ok: true, partner }, options);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/partners/conversions') {
          const body = await readJsonBody(req, 64 * 1024);
          const conversion = partnerService.adminRecordConversion({
            adminUserId: userId,
            partnerId: body.partnerId,
            clickId: body.clickId,
            externalReference: body.externalReference,
            evidenceSource: body.evidenceSource,
            commissionZarCents: body.commissionZarCents,
            status: body.status,
          });
          sendJson(req, res, 201, { ok: true, conversion }, options);
          return;
        }
      }

      /* ----------------------- Vault Keys Endpoints ----------------------- */
      if (pathname === '/api/vault/keys' || pathname.startsWith('/api/vault/keys/')) {
        if (req.method === 'GET') {
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              encryption: 'aes-256-gcm',
              keys: store.listKeysMetadata(userId),
            },
            options
          );
          return;
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const saved = store.setKey({
              userId,
              provider: body.provider,
              apiKey: body.apiKey,
              consentAccepted: body.consentAccepted,
            });
            sendJson(req, res, 201, { ok: true, key: saved }, options);
          } catch (err) {
            sendJson(
              req,
              res,
              400,
              { ok: false, error: err instanceof Error ? err.message : 'Invalid vault request' },
              options
            );
          }
          return;
        }
        if (req.method === 'DELETE') {
          const pathProvider = pathname.startsWith('/api/vault/keys/')
            ? pathname.slice('/api/vault/keys/'.length)
            : null;
          const provider = pathProvider || url.searchParams.get('provider') || 'all';
          const removedCount = store.deleteKey(userId, provider);
          sendJson(
            req,
            res,
            200,
            { ok: true, removedCount, keys: store.listKeysMetadata(userId) },
            options
          );
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/vault/rotate') {
        const body = await readJsonBody(req);
        const rotated = store.rotateKey(userId, body.provider || 'all');
        sendJson(
          req,
          res,
          200,
          { ok: true, rotatedCount: rotated.length, keys: store.listKeysMetadata(userId) },
          options
        );
        return;
      }

      /* ---------------------- Daily Hunt Endpoints ------------------------ */
      if (req.method === 'GET' && pathname === '/api/daily-hunt/status') {
        const profileId = url.searchParams.get('profileId') || 'default';
        const timezone = url.searchParams.get('timezone');
        sendJson(
          req,
          res,
          200,
          { ok: true, ...scheduler.getStatus(userId, profileId, timezone) },
          options
        );
        return;
      }

      if (pathname === '/api/daily-hunt/schedule') {
        if (req.method === 'GET') {
          const profileId = url.searchParams.get('profileId') || 'default';
          sendJson(
            req,
            res,
            200,
            { ok: true, schedule: scheduler.getSchedule(userId, profileId) },
            options
          );
          return;
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const schedule = scheduler.upsertSchedule(userId, body);
          sendJson(req, res, 200, { ok: true, schedule }, options);
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/daily-hunt/run') {
        const body = await readJsonBody(req);
        const outcome = await scheduler.runDailyHuntOnce({
          userId,
          profileId: body.profileId || 'default',
          timezone: body.timezone,
          mode: body.mode || 'server-scheduled',
          allowVaultByok: Boolean(body.allowVaultByok),
          sourcesToScan: body.sourcesToScan,
        });
        sendJson(req, res, outcome.status, { ok: outcome.executed, ...outcome }, options);
        return;
      }

      /* ---------------------- User Data Sync Routes ----------------------- */
      if (pathname === '/api/sync/state') {
        if (req.method === 'GET') {
          const syncRecord = store.getUserSyncState(userId);
          sendJson(
            req,
            res,
            200,
            {
              ok: true,
              userId,
              state: syncRecord?.state ?? null,
              updatedAt: syncRecord?.updatedAt ?? null,
            },
            options
          );
          return;
        }
        if (req.method === 'PUT' || req.method === 'POST') {
          const body = await readJsonBody(req);
          const saved = store.upsertUserSyncState(userId, body.state ?? body);
          sendJson(
            req,
            res,
            200,
            { ok: true, userId, state: saved.state, updatedAt: saved.updatedAt },
            options
          );
          return;
        }
      }

      /* -------------------- Backup & Cascading Account Wipe --------------- */
      if (req.method === 'GET' && pathname === '/api/account/backup') {
        const snapshot = store.createBackupSnapshot(userId);
        sendJson(req, res, 200, { ok: true, backup: snapshot }, options);
        return;
      }

      if (req.method === 'DELETE' && pathname === '/api/account') {
        const result = store.deleteUserAccount(userId);
        sendJson(req, res, 200, { ok: true, ...result }, options);
        return;
      }

      sendJson(
        req,
        res,
        404,
        { ok: false, error: `Unknown endpoint: ${req.method} ${pathname}` },
        options
      );
    } catch (err) {
      sendJson(
        req,
        res,
        err?.statusCode || 500,
        { ok: false, error: err instanceof Error ? err.message : 'Internal server error' },
        options
      );
    }
  });

  function close() {
    scheduler.stop();
    store.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    store,
    auth,
    scheduler,
    aiService,
    billingService,
    studentService,
    employerService,
    partnerService,
    adminService,
    close,
  };
}

const isMainEntry =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainEntry) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const instance = createHuntGridServer();
  instance.server.listen(port, host, () => {
    console.log(
      `[huntgrid-server] listening on http://${host}:${port} (SQLite + Auth + Quotas + DeepSeek AI + Paystack + Employer + Admin)`
    );
  });

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
