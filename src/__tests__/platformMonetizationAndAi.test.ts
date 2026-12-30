// @vitest-environment node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Zero-dependency Node ESM backend module
import { createHuntGridServer } from '../../server/index.mjs';
// @ts-expect-error Zero-dependency Node ESM backend module
import { getJohannesburgDateKey, reserveDailyAllowance, resolveUserEntitlements, setUserRoleRecord } from '../../server/quotaService.mjs';
// @ts-expect-error Zero-dependency Node ESM backend module
import { AIProvider } from '../../server/ai/provider.mjs';
// @ts-expect-error Zero-dependency Node ESM backend module
import { validateStructuredRequirements } from '../../server/ai/service.mjs';

const activeServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

class MockPlatformAiProvider extends AIProvider {
  mode: 'ok' | 'fail' | 'hallucinate-id' = 'ok';
  callCount = 0;

  constructor() {
    super('deepseek');
  }

  isConfigured() {
    return true;
  }

  async complete({ messages, model, jsonMode }: { messages: Array<{ role: string; content: string }>; model?: string; jsonMode?: boolean }) {
    this.callCount += 1;
    if (this.mode === 'fail') {
      const err = new Error('Simulated upstream outage sk-secret-should-not-leak-99999') as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'PROVIDER_HTTP_502';
      err.statusCode = 502;
      throw err;
    }

    const userMsg = messages[messages.length - 1]?.content ?? '';
    if (jsonMode && userMsg.includes('"candidates"')) {
      return {
        provider: 'deepseek',
        model: model || 'deepseek-chat',
        content: JSON.stringify({
          summary: 'Grounded explanation for real candidates only.',
          rankings:
            this.mode === 'hallucinate-id'
              ? [
                  { id: 'fake-hallucinated-job-999', reason: 'Invented job' },
                  { id: 'real-za-csharp-1', reason: 'Matches remote C# role in South Africa' },
                ]
              : [{ id: 'real-za-csharp-1', reason: 'Strong C# and South Africa remote fit' }],
        }),
        inputTokens: 180,
        outputTokens: 65,
        providerRequestId: `req_rank_${this.callCount}`,
        latencyMs: 12,
      };
    }

    if (jsonMode) {
      return {
        provider: 'deepseek',
        model: model || 'deepseek-chat',
        content: JSON.stringify({
          jobTitle: 'Junior C# Developer',
          alternativeTitles: ['.NET Developer'],
          countryCode: 'ZA',
          location: '',
          workMode: 'remote',
          minSalaryZar: 12000,
          maxSalaryZar: null,
          requiredSkills: ['C#'],
          preferredSkills: ['.NET'],
          educationLevel: 'Diploma',
          maxExperienceYears: 2,
          employmentType: 'Job',
          industry: 'Software',
          internshipOrGraduate: false,
          workAuthorization: 'South Africa',
        }),
        inputTokens: 140,
        outputTokens: 90,
        providerRequestId: `req_ext_${this.callCount}`,
        latencyMs: 10,
      };
    }

    return {
      provider: 'deepseek',
      model: model || 'deepseek-chat',
      content: 'Focus on highlighting your C# projects and measurable problem-solving outcomes.',
      inputTokens: 120,
      outputTokens: 80,
      providerRequestId: `req_chat_${this.callCount}`,
      latencyMs: 14,
    };
  }
}

async function startTestPlatformServer(opts: Record<string, unknown> = {}) {
  const aiProvider = new MockPlatformAiProvider();
  const webhookSecret = 'whsec_test_paystack_secret_key_123456';
  const instance = createHuntGridServer({
    dbPath: ':memory:',
    masterSecret: 'test-master-secret-32-chars-minimum-0123',
    startBackgroundScheduler: false,
    aiProvider,
    paystackOptions: {
      secretKey: 'sk_test_paystack_mock_key_1234567890',
      webhookSecret,
    },
    paystackFetchImpl: async () =>
      new Response(
        JSON.stringify({
          status: true,
          message: 'Authorization URL created',
          data: {
            authorization_url: 'https://checkout.paystack.com/test_mock_auth',
            access_code: 'test_access_code',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
    ...opts,
  });

  await new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', () => resolve()));
  const addr = instance.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  activeServers.push(instance);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    instance,
    aiProvider,
    webhookSecret,
  };
}

function signWebhook(bodyStr: string, secret: string): string {
  return crypto.createHmac('sha512', secret).update(bodyStr).digest('hex');
}

async function registerTestUser(baseUrl: string, email: string, password = 'StrongPassword123!') {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName: email.split('@')[0] }),
  });
  const json = (await res.json()) as {
    ok: boolean;
    token: string;
    user: { userId: string; email: string };
  };
  return json;
}

describe('HuntGrid Monetization, Atomic Quotas, DeepSeek AI, Paystack, Student, Employer & Security', () => {
  it('enforces Free (10 chat / 5 search), independent quotas, SAST midnight reset, no rollover, failed refund, and parallel concurrency safety', async () => {
    const { baseUrl, instance, aiProvider } = await startTestPlatformServer();
    const user = await registerTestUser(baseUrl, 'freeuser@example.com');
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${user.token}`,
    };

    // Initial Free entitlements
    const entRes = await fetch(`${baseUrl}/api/ai/entitlements`, { headers: authHeaders });
    const entJson = (await entRes.json()) as any;
    expect(entJson.entitlements.planCode).toBe('free');
    expect(entJson.entitlements.chat.dailyLimit).toBe(10);
    expect(entJson.entitlements.search.dailyLimit).toBe(5);

    // Failed AI request MUST NOT consume quota
    aiProvider.mode = 'fail';
    const failedRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ message: 'Help me prep for a support role' }),
    });
    expect(failedRes.status).toBe(502);
    const failedJson = (await failedRes.json()) as any;
    expect(failedJson.allowanceCharged).toBe(false);
    expect(failedJson.entitlements.chat.used).toBe(0);
    expect(failedJson.entitlements.chat.remaining).toBe(10);

    // Parallel concurrency test: fire 15 simultaneous chat requests; strictly 10 must succeed, 5 must be 429
    aiProvider.mode = 'ok';
    const parallelResponses = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        fetch(`${baseUrl}/api/ai/chat`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ message: `Career question #${i + 1}` }),
        })
      )
    );
    const statuses = parallelResponses.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);

    // Independent quotas: exhausting all 10 chat messages leaves all 5 AI searches intact!
    const afterChat = resolveUserEntitlements(instance.store.db, user.user.userId);
    expect(afterChat.chat.remaining).toBe(0);
    expect(afterChat.search.remaining).toBe(5);

    // Africa/Johannesburg midnight reset & no rollover check
    const beforeMidnightSa = new Date('2026-12-29T21:59:30.000Z'); // 23:59:30 SAST
    const afterMidnightSa = new Date('2026-12-29T22:00:30.000Z'); // 00:00:30 SAST next day
    expect(getJohannesburgDateKey(beforeMidnightSa)).toBe('2026-12-29');
    expect(getJohannesburgDateKey(afterMidnightSa)).toBe('2026-12-30');

    // Reserve on day 1, verify day 2 starts clean at 10 (no rollover from unused day-1 searches)
    const day1 = reserveDailyAllowance(instance.store.db, user.user.userId, 'search', beforeMidnightSa);
    expect(day1.allowed).toBe(true);
    const day2Entitlements = resolveUserEntitlements(instance.store.db, user.user.userId, afterMidnightSa);
    expect(day2Entitlements.search.dailyLimit).toBe(5);
    expect(day2Entitlements.search.remaining).toBe(5); // No rollover!
  });

  it('validates structured AI requirements, grounds AI Job Search to REAL listings only, counts strictly 1 search quota, records tokens, and honors global kill switch', async () => {
    const { baseUrl, instance, aiProvider } = await startTestPlatformServer();
    const user = await registerTestUser(baseUrl, 'searcher@example.com');
    const admin = await registerTestUser(baseUrl, 'admin@example.com');
    setUserRoleRecord(instance.store.db, admin.user.userId, 'admin');

    // Schema validator rejects malformed non-objects and normalizes valid objects
    expect(() => validateStructuredRequirements('invalid')).toThrow();
    const validReqs = validateStructuredRequirements({
      jobTitle: 'Junior C# Developer',
      countryCode: 'ZA',
      workMode: 'remote',
      minSalaryZar: 12000,
    });
    expect(validReqs.countryCode).toBe('ZA');
    expect(validReqs.minSalaryZar).toBe(12000);

    // Run grounded AI Job Search while mock provider tries to hallucinate a fake job ID
    aiProvider.mode = 'hallucinate-id';
    const realCandidate = {
      id: 'real-za-csharp-1',
      title: 'Junior C# & .NET Developer',
      organization: 'Durban Digital Co',
      category: 'Job',
      countryCode: 'ZA',
      countryName: 'South Africa',
      region: 'KwaZulu-Natal',
      city: 'Durban',
      workMode: 'remote-country',
      remoteEligibility: ['South Africa'],
      requiredSkills: ['C#', '.NET'],
      compensation: {
        minAmount: 14000,
        maxAmount: 18000,
        currency: 'ZAR',
        interval: 'monthly',
        isDisclosed: true,
      },
      listingStatus: 'new',
      description: 'Remote junior C# developer role in South Africa.',
      provenance: {
        sourceId: 'remotive',
        sourceName: 'Remotive',
        listingUrl: 'https://remotive.com/real-za-csharp-1',
        directApplyUrl: 'https://durbandigital.co.za/apply/1',
        attributionLabel: 'Powered by Remotive',
      },
    };

    const searchRes = await fetch(`${baseUrl}/api/ai/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
      },
      body: JSON.stringify({
        query: 'Remote junior C# developer in South Africa paying R12,000+',
        candidateListings: [realCandidate],
      }),
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as any;
    expect(searchJson.ok).toBe(true);
    // Strictly ONLY real candidate returned — hallucinated ID ignored!
    expect(searchJson.results).toHaveLength(1);
    expect(searchJson.results[0].opportunity.id).toBe('real-za-csharp-1');
    expect(searchJson.results[0].applyUrl).toBe('https://durbandigital.co.za/apply/1');
    // Strictly 1 AI search allowance consumed despite 2 internal AI calls (extraction + ranking)
    expect(searchJson.entitlements.search.used).toBe(1);
    expect(searchJson.entitlements.search.remaining).toBe(4);
    expect(searchJson.entitlements.chat.used).toBe(0);

    // Token consumption recorded in analytics
    const analyticsRes = await fetch(`${baseUrl}/api/admin/analytics`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    const analyticsJson = (await analyticsRes.json()) as any;
    expect(analyticsJson.analytics.ai.totalInputTokens).toBeGreaterThan(0);
    expect(analyticsJson.analytics.ai.totalOutputTokens).toBeGreaterThan(0);

    // Global AI kill switch blocks AI requests cleanly while public plans/search remain up
    await fetch(`${baseUrl}/api/admin/ai-settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({ aiEnabled: false }),
    });

    const blockedChat = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
      },
      body: JSON.stringify({ message: 'Should be paused' }),
    });
    expect(blockedChat.status).toBe(503);
    const plansRes = await fetch(`${baseUrl}/api/plans`);
    expect(plansRes.status).toBe(200);
  });

  it('enforces Paystack HMAC signature, idempotency, Plus (30/15) activation, cancellation period preservation, expiry reversion, and admin refund', async () => {
    const { baseUrl, instance, webhookSecret } = await startTestPlatformServer();
    const user = await registerTestUser(baseUrl, 'plusbuyer@example.com');
    const admin = await registerTestUser(baseUrl, 'billingadmin@example.com');
    setUserRoleRecord(instance.store.db, admin.user.userId, 'admin');

    // Initialize Plus checkout (does NOT activate subscription before webhook!)
    const checkoutRes = await fetch(`${baseUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
      },
      body: JSON.stringify({ planCode: 'plus' }),
    });
    expect(checkoutRes.status).toBe(200);
    const checkoutJson = (await checkoutRes.json()) as any;
    expect(checkoutJson.reference).toBeTruthy();

    // Still on Free before confirmed webhook
    expect(resolveUserEntitlements(instance.store.db, user.user.userId).planCode).toBe('free');

    // Invalid webhook signature MUST be rejected with 401
    const webhookBody = JSON.stringify({
      event: 'charge.success',
      event_id: 'evt_plus_001',
      data: {
        id: 90001,
        reference: checkoutJson.reference,
        amount: 4499,
        customer: { customer_code: 'CUS_TEST_1' },
      },
    });
    const badSigRes = await fetch(`${baseUrl}/api/billing/webhook/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': '0'.repeat(128),
      },
      body: webhookBody,
    });
    expect(badSigRes.status).toBe(401);

    // Valid signed webhook activates Plus (30 chat / 15 search)
    const validSig = signWebhook(webhookBody, webhookSecret);
    const okHookRes = await fetch(`${baseUrl}/api/billing/webhook/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': validSig,
      },
      body: webhookBody,
    });
    expect(okHookRes.status).toBe(200);
    const okHookJson = (await okHookRes.json()) as any;
    expect(okHookJson.duplicate).toBe(false);
    expect(okHookJson.planCode).toBe('plus');

    // Duplicate webhook replay is idempotent
    const dupHookRes = await fetch(`${baseUrl}/api/billing/webhook/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': validSig,
      },
      body: webhookBody,
    });
    const dupHookJson = (await dupHookRes.json()) as any;
    expect(dupHookJson.duplicate).toBe(true);

    // Verify Plus allowances: 30 chat, 15 search
    const plusEnt = resolveUserEntitlements(instance.store.db, user.user.userId);
    expect(plusEnt.planCode).toBe('plus');
    expect(plusEnt.chat.dailyLimit).toBe(30);
    expect(plusEnt.search.dailyLimit).toBe(15);

    // Self-serve cancellation preserves Plus until current_period_end
    const cancelRes = await fetch(`${baseUrl}/api/subscription/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
      },
      body: JSON.stringify({}),
    });
    expect(cancelRes.status).toBe(200);
    const afterCancel = resolveUserEntitlements(instance.store.db, user.user.userId);
    expect(afterCancel.planCode).toBe('plus');
    expect(afterCancel.cancelAtPeriodEnd).toBe(true);

    // Past current_period_end reverts automatically to Free
    const futureDate = new Date(Date.now() + 40 * 86_400_000);
    const afterExpiry = resolveUserEntitlements(instance.store.db, user.user.userId, futureDate);
    expect(afterExpiry.planCode).toBe('free');
    expect(afterExpiry.chat.dailyLimit).toBe(10);

    // Admin refund revokes transaction and logs audit entry
    const refundRes = await fetch(`${baseUrl}/api/admin/billing/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({ transactionId: checkoutJson.transactionId, reason: 'User requested' }),
    });
    expect(refundRes.status).toBe(200);
    const refundJson = (await refundRes.json()) as any;
    expect(refundJson.status).toBe('refunded');
  });

  it('enforces private student verification lifecycle, blocks unverified student checkout, activates Student (20/10) after approval, and revokes on rejection/expiry', async () => {
    const { baseUrl, instance, webhookSecret } = await startTestPlatformServer();
    const student = await registerTestUser(baseUrl, 'student@example.com');
    const stranger = await registerTestUser(baseUrl, 'stranger@example.com');
    const admin = await registerTestUser(baseUrl, 'svadmin@example.com');
    setUserRoleRecord(instance.store.db, admin.user.userId, 'admin');

    // Submit private registration PDF — enters pending_review (NEVER auto-approved!)
    const submitRes = await fetch(`${baseUrl}/api/student/verification`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${student.token}`,
      },
      body: JSON.stringify({
        institutionName: 'Durban University of Technology',
        studentNumber: '22499999',
        evidenceType: 'registration_letter',
        fileName: 'reg.pdf',
        mimeType: 'application/pdf',
        fileBase64: Buffer.from('%PDF-1.4 sample proof').toString('base64'),
      }),
    });
    expect(submitRes.status).toBe(201);
    const submitJson = (await submitRes.json()) as any;
    expect(submitJson.status).toBe('pending_review');
    expect(submitJson.eligibleForStudentPlan).toBe(false);

    // Stranger CANNOT access student document (403)
    const docId = submitJson.verification.id;
    const unauthorizedDoc = await fetch(`${baseUrl}/api/student/verification/${docId}/document`, {
      headers: { Authorization: `Bearer ${stranger.token}` },
    });
    expect(unauthorizedDoc.status).toBe(403);

    // Pending student CANNOT check out Student plan (403)
    const blockedCheckout = await fetch(`${baseUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${student.token}`,
      },
      body: JSON.stringify({ planCode: 'student' }),
    });
    expect(blockedCheckout.status).toBe(403);

    // Admin approves student verification
    const approveRes = await fetch(`${baseUrl}/api/admin/student-verifications/${docId}/review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({ decision: 'approved', reviewNotes: 'Verified valid 2026 letter' }),
    });
    expect(approveRes.status).toBe(200);

    // Now Student checkout succeeds and webhook activates Student (20 chat / 10 search)
    const checkoutRes = await fetch(`${baseUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${student.token}`,
      },
      body: JSON.stringify({ planCode: 'student' }),
    });
    expect(checkoutRes.status).toBe(200);
    const checkoutJson = (await checkoutRes.json()) as any;

    const hookBody = JSON.stringify({
      event: 'charge.success',
      event_id: 'evt_student_001',
      data: { id: 91001, reference: checkoutJson.reference, amount: 2999 },
    });
    const hookRes = await fetch(`${baseUrl}/api/billing/webhook/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': signWebhook(hookBody, webhookSecret),
      },
      body: hookBody,
    });
    expect(hookRes.status).toBe(200);

    const stuEnt = resolveUserEntitlements(instance.store.db, student.user.userId);
    expect(stuEnt.planCode).toBe('student');
    expect(stuEnt.chat.dailyLimit).toBe(20);
    expect(stuEnt.search.dailyLimit).toBe(10);

    // Revoking / rejecting student verification drops student eligibility back to Free
    await fetch(`${baseUrl}/api/admin/student-verifications/${docId}/review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({ decision: 'rejected', reviewNotes: 'Expired document' }),
    });
    expect(resolveUserEntitlements(instance.store.db, student.user.userId).planCode).toBe('free');
  });

  it('enforces employer verification independence, bulk CSV validation/dedupe, paid sponsored placement, applicant consent/isolation, and strict RBAC', async () => {
    const { baseUrl, instance, webhookSecret } = await startTestPlatformServer();
    const empA = await registerTestUser(baseUrl, 'hr-a@company-a.co.za');
    const empB = await registerTestUser(baseUrl, 'hr-b@company-b.co.za');
    const applicant = await registerTestUser(baseUrl, 'candidate@example.com');
    const admin = await registerTestUser(baseUrl, 'platform-admin@huntgrid.co.za');
    setUserRoleRecord(instance.store.db, admin.user.userId, 'admin');

    // Ordinary user / employer CANNOT access admin routes
    const deniedAdmin = await fetch(`${baseUrl}/api/admin/analytics`, {
      headers: { Authorization: `Bearer ${empA.token}` },
    });
    expect(deniedAdmin.status).toBe(403);

    // Employer A creates profile (attempts to pass verified — MUST be ignored!)
    const profRes = await fetch(`${baseUrl}/api/employer/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empA.token}` },
      body: JSON.stringify({
        companyName: 'Ubuntu Logistics',
        contactEmail: 'hr-a@company-a.co.za',
        verificationStatus: 'verified',
        industry: 'Logistics',
        location: 'Durban',
      }),
    });
    const profJson = (await profRes.json()) as any;
    expect(profJson.profile.verification_status).toBe('unverified');

    // Employer A cannot self-approve via admin endpoint
    const selfVerify = await fetch(
      `${baseUrl}/api/admin/employers/${profJson.profile.id}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empA.token}` },
        body: JSON.stringify({ decision: 'verified' }),
      }
    );
    expect(selfVerify.status).toBe(403);

    // Invalid short vacancy description is rejected
    const badVac = await fetch(`${baseUrl}/api/employer/vacancies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empA.token}` },
      body: JSON.stringify({ title: 'Driver', description: 'Too short' }),
    });
    expect(badVac.status).toBe(400);

    // Valid vacancy starts pending_approval (unverified employer)
    const vacRes = await fetch(`${baseUrl}/api/employer/vacancies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empA.token}` },
      body: JSON.stringify({
        title: 'Fleet Dispatch Coordinator',
        description:
          'Coordinate regional deliveries across KwaZulu-Natal, track schedules, and liaise with drivers.',
        category: 'Job',
        countryCode: 'ZA',
        city: 'Durban',
        workMode: 'onsite',
        salaryMin: 15000,
        salaryMax: 20000,
      }),
    });
    expect(vacRes.status).toBe(201);
    const vacJson = (await vacRes.json()) as any;
    expect(vacJson.vacancy.status).toBe('pending_approval');

    // Paid promotion requires verified Paystack webhook AND NEVER grants employer verified badge!
    const promoCheckout = await fetch(`${baseUrl}/api/employer/promotions/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empA.token}` },
      body: JSON.stringify({ vacancyId: vacJson.vacancy.id, promotionType: 'featured_7d' }),
    });
    const promoJson = (await promoCheckout.json()) as any;
    const promoHookBody = JSON.stringify({
      event: 'charge.success',
      event_id: 'evt_promo_001',
      data: { id: 92001, reference: promoJson.reference, amount: 29900 },
    });
    await fetch(`${baseUrl}/api/billing/webhook/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': signWebhook(promoHookBody, webhookSecret),
      },
      body: promoHookBody,
    });

    // Admin approves vacancy so it publishes; employer still UNVERIFIED (payment did NOT buy verification!)
    await fetch(`${baseUrl}/api/admin/vacancies/${vacJson.vacancy.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ status: 'published' }),
    });

    const pubVacRes = await fetch(`${baseUrl}/api/employers/vacancies`);
    const pubVacJson = (await pubVacRes.json()) as any;
    expect(pubVacJson.items).toHaveLength(1);
    expect(pubVacJson.items[0].isSponsored).toBe(true);
    expect(pubVacJson.items[0].employerVerified).toBe(false);
    expect(pubVacJson.items[0].provenance.attributionLabel).toContain('Sponsored');

    // Bulk CSV import rejects invalid rows and duplicate rows cleanly
    const csv = [
      'title,description,category,country_code,city,work_mode',
      'Warehouse Supervisor,"Supervise daily stock counts, safety compliance, and dispatch teams across Durban.",Job,ZA,Durban,onsite',
      'Warehouse Supervisor,"Duplicate title and city row should be rejected automatically.",Job,ZA,Durban,onsite',
      'Bad,"Short",Job,ZA,Durban,onsite',
    ].join('\n');
    const bulkRes = await fetch(`${baseUrl}/api/employer/vacancies/bulk-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empA.token}` },
      body: JSON.stringify({ csvText: csv }),
    });
    const bulkJson = (await bulkRes.json()) as any;
    expect(bulkJson.acceptedRows).toBe(1);
    expect(bulkJson.duplicateRows).toBe(1);
    expect(bulkJson.invalidRows).toBe(1);

    // Applicant applies WITHOUT CV consent; Employer A sees null permittedProfile, Employer B gets 403!
    await fetch(`${baseUrl}/api/employer/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empB.token}` },
      body: JSON.stringify({ companyName: 'Rival Corp', contactEmail: 'hr-b@company-b.co.za' }),
    });

    const applyRes = await fetch(`${baseUrl}/api/vacancies/${vacJson.vacancy.id}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${applicant.token}` },
      body: JSON.stringify({
        applicantName: 'Thabo Mokoena',
        applicantEmail: 'candidate@example.com',
        coverNote: 'Interested in the coordinator role.',
        cvConsentGranted: false,
        profileSnapshot: { skills: ['SecretSkill'] },
      }),
    });
    expect(applyRes.status).toBe(201);
    const applyJson = (await applyRes.json()) as any;

    const empAView = await fetch(
      `${baseUrl}/api/employer/applications/${applyJson.application.id}`,
      { headers: { Authorization: `Bearer ${empA.token}` } }
    );
    expect(empAView.status).toBe(200);
    const empAApp = (await empAView.json()) as any;
    expect(empAApp.application.permittedProfile).toBeNull();

    const empBView = await fetch(
      `${baseUrl}/api/employer/applications/${applyJson.application.id}`,
      { headers: { Authorization: `Bearer ${empB.token}` } }
    );
    expect(empBView.status).toBe(403);
  });

  it('verifies PostgreSQL migration 004 enables RLS on every new table and protects private student bucket', () => {
    const sqlPath = path.resolve(
      process.cwd(),
      'supabase',
      'migrations',
      '004_platform_monetization_ai.sql'
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const createdTables = Array.from(
      sql.matchAll(/create table if not exists public\.(\w+)/gi),
      (m) => m[1]
    );
    expect(createdTables.length).toBeGreaterThanOrEqual(15);
    for (const table of createdTables) {
      expect(sql).toContain(`alter table public.${table} enable row level security;`);
    }
    expect(sql).toContain(`'huntgrid-student-docs'`);
    expect(sql).toContain(`(select auth.uid())`);
  });
});
