import { loadAuthSession } from './syncClient';
import type { Opportunity } from '../types';

function getAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const session = loadAuthSession();
  if (session?.token) {
    return { ...extra, Authorization: `Bearer ${session.token}` };
  }
  return extra;
}

export interface SubscriptionPlanInfo {
  planCode: 'free' | 'student' | 'plus';
  displayName: string;
  priceZarCents: number;
  priceZarFormatted: string;
  billingInterval: string;
  dailyChatLimit: number;
  dailySearchLimit: number;
  monthlyEquivalentChat30d: number;
  monthlyEquivalentSearch30d: number;
  requiresStudentVerification: boolean;
  description: string;
  recurringTerms: string;
}

export interface UserEntitlements {
  planCode: 'free' | 'student' | 'plus';
  displayName: string;
  priceZarCents: number;
  billingInterval: string;
  subscriptionStatus: string;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
  studentVerificationStatus: string;
  studentVerificationExpiresAt: string | null;
  timezone: string;
  usageDateZa: string;
  resetsAtIso: string;
  chat: {
    dailyLimit: number;
    monthlyEquivalent30d: number;
    used: number;
    reserved: number;
    remaining: number;
  };
  search: {
    dailyLimit: number;
    monthlyEquivalent30d: number;
    used: number;
    reserved: number;
    remaining: number;
  };
}

export interface PaymentHistoryRecord {
  id: string;
  reference: string;
  provider: string;
  purpose: string;
  amount_zar_cents: number;
  currency: string;
  status: string;
  receipt_number: string | null;
  created_at: string;
}

export interface StudentVerificationPayload {
  status: string;
  eligibleForStudentPlan: boolean;
  verification: {
    id: string;
    institutionName: string;
    studentNumberMasked: string;
    institutionEmail: string;
    evidenceType: string;
    fileName: string;
    hasStoredDocument: boolean;
    status: string;
    submittedAt: string;
    reviewedAt: string | null;
    reviewNotes: string;
    expiresAt: string | null;
    documentDeletedAt: string | null;
  } | null;
  history: Array<{
    previous_status: string | null;
    new_status: string;
    notes: string;
    created_at: string;
  }>;
  popiaNotice: string;
}

export interface PromotionPackage {
  promotionType: string;
  label: string;
  durationDays: number;
  priceZarCents: number;
  priceZarFormatted: string;
  description: string;
  active: boolean;
}

export interface PublicPartner {
  id: string;
  name: string;
  category: string;
  description: string;
  destinationUrl: string;
  referralCode: string;
  disclosureText: string;
}

export const FALLBACK_PUBLIC_PLANS: SubscriptionPlanInfo[] = [
  {
    planCode: 'free',
    displayName: 'Free Plan',
    priceZarCents: 0,
    priceZarFormatted: 'R0',
    billingInterval: 'monthly',
    dailyChatLimit: 10,
    dailySearchLimit: 5,
    monthlyEquivalentChat30d: 300,
    monthlyEquivalentSearch30d: 150,
    requiresStudentVerification: false,
    description:
      'Unlimited manual job search, filters, CV studio, and 10 AI messages + 5 AI searches daily.',
    recurringTerms: 'Free forever. No card required.',
  },
  {
    planCode: 'student',
    displayName: 'HuntGrid Student',
    priceZarCents: 2999,
    priceZarFormatted: 'R29.99',
    billingInterval: 'monthly',
    dailyChatLimit: 20,
    dailySearchLimit: 10,
    monthlyEquivalentChat30d: 600,
    monthlyEquivalentSearch30d: 300,
    requiresStudentVerification: true,
    description:
      'Discounted plan for verified students with 20 AI messages + 10 AI searches daily.',
    recurringTerms:
      'Billed monthly in ZAR (R29.99/month). Requires approved student verification. Daily AI allowances reset at midnight Africa/Johannesburg time and do not roll over. Cancel anytime.',
  },
  {
    planCode: 'plus',
    displayName: 'HuntGrid Plus',
    priceZarCents: 4499,
    priceZarFormatted: 'R44.99',
    billingInterval: 'monthly',
    dailyChatLimit: 30,
    dailySearchLimit: 15,
    monthlyEquivalentChat30d: 900,
    monthlyEquivalentSearch30d: 450,
    requiresStudentVerification: false,
    description:
      'Higher daily AI allowances: 30 AI messages + 15 AI searches daily alongside all free tools.',
    recurringTerms:
      'Billed monthly in ZAR (R44.99/month). Daily AI allowances reset at midnight Africa/Johannesburg time and do not roll over. Cancel anytime.',
  },
];

async function safeJsonFetch<T>(url: string, init?: RequestInit): Promise<T & { ok?: boolean; error?: string; statusCode?: number }> {
  try {
    const res = await fetch(url, init);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ...(data as T), ok: Boolean(res.ok && data.ok !== false), statusCode: res.status };
  } catch (err) {
    return {
      ok: false,
      statusCode: 0,
      error:
        err instanceof Error
          ? err.message
          : 'HuntGrid backend server is unavailable. Start the backend server to use server-managed features.',
    } as T & { ok?: boolean; error?: string; statusCode?: number };
  }
}

export async function fetchSubscriptionPlans(): Promise<{
  plans: SubscriptionPlanInfo[];
  paymentMode: string;
  fromServer: boolean;
}> {
  const res = await safeJsonFetch<{
    plans?: SubscriptionPlanInfo[];
    paymentMode?: string;
  }>('/api/plans');
  if (res.ok && Array.isArray(res.plans) && res.plans.length > 0) {
    return {
      plans: res.plans,
      paymentMode: res.paymentMode ?? 'unconfigured',
      fromServer: true,
    };
  }
  return { plans: FALLBACK_PUBLIC_PLANS, paymentMode: 'unconfigured', fromServer: false };
}

export async function fetchUserSubscriptionAndEntitlements() {
  return safeJsonFetch<{
    entitlements?: UserEntitlements;
    paymentConfig?: { provider: string; configured: boolean; mode: string; currency: string };
    payments?: PaymentHistoryRecord[];
  }>('/api/subscription', {
    headers: getAuthHeaders(),
  });
}

export async function fetchAiEntitlements() {
  return safeJsonFetch<{
    entitlements?: UserEntitlements;
    provider?: { name: string; configured: boolean; enabled: boolean };
  }>('/api/ai/entitlements', {
    headers: getAuthHeaders(),
  });
}

export async function sendPlatformAiChat(payload: {
  message: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  careerSummary?: Record<string, unknown>;
}) {
  return safeJsonFetch<{
    reply?: string;
    model?: string;
    provider?: string;
    privacyNotice?: string;
    entitlements?: UserEntitlements;
    code?: string;
  }>('/api/ai/chat', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
}

export async function runPlatformAiJobSearch(payload: {
  query: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  candidateListings: Opportunity[];
}) {
  return safeJsonFetch<{
    summary?: string;
    requirements?: Record<string, unknown>;
    results?: Array<{
      opportunity: Opportunity;
      matchScore: number;
      matchReasons: string[];
      freshnessStatus: string;
      sourceAttribution: string;
      applyUrl: string;
    }>;
    entitlements?: UserEntitlements;
    code?: string;
  }>('/api/ai/search', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
}

export async function startSubscriptionCheckout(planCode: 'plus' | 'student') {
  return safeJsonFetch<{
    authorizationUrl?: string;
    reference?: string;
    mode?: string;
    code?: string;
    recurringTerms?: string;
  }>('/api/billing/checkout', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ planCode }),
  });
}

export async function cancelUserSubscription() {
  return safeJsonFetch<{
    message?: string;
    entitlements?: UserEntitlements;
  }>('/api/subscription/cancel', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({}),
  });
}

export async function fetchStudentVerification() {
  return safeJsonFetch<StudentVerificationPayload>('/api/student/verification', {
    headers: getAuthHeaders(),
  });
}

export async function submitStudentVerification(payload: {
  institutionName: string;
  studentNumber: string;
  institutionEmail: string;
  evidenceType: string;
  fileName?: string;
  mimeType?: string;
  fileBase64?: string;
}) {
  return safeJsonFetch<StudentVerificationPayload>('/api/student/verification', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
}

export async function deleteStudentDocument() {
  return safeJsonFetch<{ deleted?: boolean; documentDeletedAt?: string }>(
    '/api/student/verification/document',
    {
      method: 'DELETE',
      headers: getAuthHeaders(),
    }
  );
}

export async function fetchEmployerDashboard() {
  return safeJsonFetch<{
    hasProfile?: boolean;
    profile?: Record<string, unknown> | null;
    monthlyPostedCount?: number;
    vacancies?: Array<Record<string, unknown>>;
    promotions?: Array<Record<string, unknown>>;
    bulkBatches?: Array<Record<string, unknown>>;
    applications?: Array<Record<string, unknown>>;
    promotionPricing?: PromotionPackage[];
  }>('/api/employer/dashboard', {
    headers: getAuthHeaders(),
  });
}

export async function saveEmployerProfile(payload: Record<string, unknown>) {
  return safeJsonFetch<{ profile?: Record<string, unknown> }>('/api/employer/profile', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
}

export async function requestEmployerVerification(evidenceNotes: string) {
  return safeJsonFetch<{ profile?: Record<string, unknown> }>(
    '/api/employer/verification/request',
    {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ evidenceNotes }),
    }
  );
}

export async function createEmployerVacancy(payload: Record<string, unknown>) {
  return safeJsonFetch<{ vacancy?: Record<string, unknown> }>('/api/employer/vacancies', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
}

export async function bulkImportEmployerCsv(csvText: string) {
  return safeJsonFetch<{
    batchId?: string;
    totalRows?: number;
    acceptedRows?: number;
    duplicateRows?: number;
    invalidRows?: number;
    errors?: Array<{ rowNumber: number; reason: string }>;
  }>('/api/employer/vacancies/bulk-csv', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ csvText }),
  });
}

export async function startPromotionCheckout(vacancyId: string, promotionType: string) {
  return safeJsonFetch<{
    authorizationUrl?: string;
    reference?: string;
    code?: string;
  }>('/api/employer/promotions/checkout', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ vacancyId, promotionType }),
  });
}

export async function updateEmployerApplicationStatus(
  applicationId: string,
  status: string,
  employerNotes: string
) {
  return safeJsonFetch<{ application?: Record<string, unknown> }>(
    `/api/employer/applications/${encodeURIComponent(applicationId)}`,
    {
      method: 'PUT',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status, employerNotes }),
    }
  );
}

export async function fetchPublicEmployerVacancies(): Promise<Opportunity[]> {
  const res = await safeJsonFetch<{ items?: Opportunity[] }>('/api/employers/vacancies');
  return res.ok && Array.isArray(res.items) ? res.items : [];
}

export async function fetchPublicPartners(): Promise<PublicPartner[]> {
  const res = await safeJsonFetch<{ partners?: PublicPartner[] }>('/api/partners');
  return res.ok && Array.isArray(res.partners) ? res.partners : [];
}

export async function trackPartnerClick(partnerId: string, referrerPath: string) {
  return safeJsonFetch<{ outboundUrl?: string; disclosureText?: string }>(
    `/api/partners/${encodeURIComponent(partnerId)}/click`,
    {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ referrerPath }),
    }
  );
}

export async function fetchAdminAnalytics() {
  return safeJsonFetch<{
    analytics?: Record<string, unknown>;
    aiHealth?: Record<string, unknown>;
  }>('/api/admin/analytics', {
    headers: getAuthHeaders(),
  });
}

export async function fetchAdminQueues() {
  return safeJsonFetch<{
    employers?: Array<Record<string, unknown>>;
    pendingBatches?: Array<Record<string, unknown>>;
    pendingVacancies?: Array<Record<string, unknown>>;
    studentVerifications?: Array<Record<string, unknown>>;
    partners?: Array<Record<string, unknown>>;
    plans?: SubscriptionPlanInfo[];
    promotionPricing?: PromotionPackage[];
    auditLogs?: Array<Record<string, unknown>>;
  }>('/api/admin/queues', {
    headers: getAuthHeaders(),
  });
}

export async function adminAction(
  path: string,
  method: 'POST' | 'PUT',
  body: Record<string, unknown>
) {
  return safeJsonFetch<Record<string, unknown>>(path, {
    method,
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
}
