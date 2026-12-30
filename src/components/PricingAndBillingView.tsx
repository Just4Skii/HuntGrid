import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  CreditCard,
  GraduationCap,
  Info,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  FALLBACK_PUBLIC_PLANS,
  cancelUserSubscription,
  fetchSubscriptionPlans,
  fetchUserSubscriptionAndEntitlements,
  startSubscriptionCheckout,
  type PaymentHistoryRecord,
  type SubscriptionPlanInfo,
  type UserEntitlements,
} from '../services/platformApi';
import { SectionHeader, Sheet } from './ui/EditorialPrimitives';

export interface PricingAndBillingViewProps {
  signedInEmail: string | null;
  onOpenAccountSync: () => void;
  onOpenStudentVerification: () => void;
  onOpenDiscover: () => void;
}

export function PricingAndBillingView({
  signedInEmail,
  onOpenAccountSync,
  onOpenStudentVerification,
  onOpenDiscover,
}: PricingAndBillingViewProps) {
  const [plans, setPlans] = useState<SubscriptionPlanInfo[]>(FALLBACK_PUBLIC_PLANS);
  const [paymentMode, setPaymentMode] = useState<string>('unconfigured');
  const [entitlements, setEntitlements] = useState<UserEntitlements | null>(null);
  const [payments, setPayments] = useState<PaymentHistoryRecord[]>([]);
  const [busyPlan, setBusyPlan] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error' | 'ok'; text: string } | null>(
    null
  );

  const loadAll = useCallback(async () => {
    const planRes = await fetchSubscriptionPlans();
    setPlans(planRes.plans);
    setPaymentMode(planRes.paymentMode);

    if (signedInEmail) {
      const subRes = await fetchUserSubscriptionAndEntitlements();
      if (subRes.ok && subRes.entitlements) {
        setEntitlements(subRes.entitlements);
        setPayments(subRes.payments ?? []);
        if (subRes.paymentConfig?.mode) {
          setPaymentMode(subRes.paymentConfig.mode);
        }
      }
    } else {
      setEntitlements(null);
      setPayments([]);
    }
  }, [signedInEmail]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      await loadAll();
    });
    return () => {
      active = false;
    };
  }, [loadAll]);

  const handleSubscribe = async (planCode: 'plus' | 'student') => {
    if (!signedInEmail) {
      onOpenAccountSync();
      return;
    }
    setBusyPlan(planCode);
    setNotice(null);
    try {
      const res = await startSubscriptionCheckout(planCode);
      if (res.ok && res.authorizationUrl) {
        setNotice({
          tone: 'ok',
          text: `Paystack checkout ready (${res.mode ?? 'test'} mode). Opening secure checkout...`,
        });
        window.open(res.authorizationUrl, '_blank', 'noopener,noreferrer');
      } else {
        setNotice({
          tone: res.code === 'STUDENT_VERIFICATION_REQUIRED' ? 'info' : 'error',
          text: res.error || 'Checkout could not be started.',
        });
      }
    } finally {
      setBusyPlan(null);
    }
  };

  const handleCancel = async () => {
    setBusyPlan('cancel');
    setNotice(null);
    try {
      const res = await cancelUserSubscription();
      if (res.ok) {
        setNotice({
          tone: 'ok',
          text: res.message || 'Subscription cancelled.',
        });
        await loadAll();
      } else {
        setNotice({ tone: 'error', text: res.error || 'Cancellation failed.' });
      }
    } finally {
      setBusyPlan(null);
    }
  };

  return (
    <div className="page-container" style={{ maxWidth: '1240px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <SectionHeader
        kicker="Finding employment is free · Optional AI subscriptions (ZAR)"
        title="Plans & Daily AI Allowances"
        subtitle="Ordinary job search, manual filters, browsing listings, CV tools, and viewing job details remain 100% unlimited on the Free Plan. Subscriptions strictly expand your daily HuntGrid AI career assistant and AI job search limits."
        actions={
          <>
            <button type="button" className="btn-secondary" onClick={onOpenStudentVerification}>
              <GraduationCap size={15} aria-hidden="true" />
              <span>Student Verification</span>
            </button>
            <button type="button" className="btn-primary" onClick={onOpenDiscover}>
              <span>Browse Free Jobs</span>
            </button>
          </>
        }
      />

      {notice && (
        <Sheet subtle ariaLabel="Billing notification">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13.5px' }}>
            <Info size={16} aria-hidden="true" />
            <span>{notice.text}</span>
          </div>
        </Sheet>
      )}

      {paymentMode !== 'live' && (
        <Sheet subtle ariaLabel="Payment environment notice">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--ink-secondary)' }}>
            <CreditCard size={16} aria-hidden="true" />
            <span>
              <strong>Paystack status ({paymentMode}):</strong>{' '}
              {paymentMode === 'test'
                ? 'Paystack sandbox/test mode is active. Subscriptions activate strictly after verified server-side webhook confirmation.'
                : 'Live Paystack credentials are not yet configured on this server. Ordinary job discovery and Free Plan tools remain fully operational.'}
            </span>
          </div>
        </Sheet>
      )}

      {/* Live Subscription & Daily Quota Meter */}
      <Sheet ariaLabel="Current subscription and daily AI allowances">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: '14px',
          }}
        >
          <div>
            <div className="editorial-kicker">Your Account &amp; Today&apos;s Allowances</div>
            <h2 style={{ fontSize: '20px', fontWeight: 700, margin: '2px 0 4px' }}>
              {entitlements ? entitlements.displayName : 'Free Plan (Guest / Not Signed In)'}
            </h2>
            <p style={{ fontSize: '13.5px', color: 'var(--ink-secondary)', margin: 0 }}>
              {entitlements
                ? `Signed in as ${signedInEmail} · Status: ${entitlements.subscriptionStatus}${entitlements.cancelAtPeriodEnd && entitlements.currentPeriodEnd ? ` (cancels after ${new Date(entitlements.currentPeriodEnd).toLocaleDateString()})` : ''}`
                : 'Sign in to track your server-enforced daily HuntGrid AI messages and AI searches, or manage a subscription.'}
            </p>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {!signedInEmail && (
              <button type="button" className="btn-primary" onClick={onOpenAccountSync}>
                <span>Sign In / Register</span>
              </button>
            )}
            {entitlements && entitlements.planCode !== 'free' && !entitlements.cancelAtPeriodEnd && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busyPlan === 'cancel'}
                onClick={() => void handleCancel()}
              >
                <span>{busyPlan === 'cancel' ? 'Cancelling...' : 'Cancel Subscription'}</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid-3" style={{ marginTop: '14px' }}>
          <div className="sheet" style={{ background: 'var(--bg-tint)' }}>
            <div className="field-label">Daily AI Career Messages</div>
            <div style={{ fontSize: '24px', fontWeight: 800 }}>
              {entitlements
                ? `${entitlements.chat.remaining} / ${entitlements.chat.dailyLimit}`
                : '10 / 10'}
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              Remaining today · 30-day equivalent: {entitlements ? entitlements.chat.monthlyEquivalent30d : 300}
            </div>
          </div>

          <div className="sheet" style={{ background: 'var(--bg-tint)' }}>
            <div className="field-label">Daily AI Job Searches</div>
            <div style={{ fontSize: '24px', fontWeight: 800 }}>
              {entitlements
                ? `${entitlements.search.remaining} / ${entitlements.search.dailyLimit}`
                : '5 / 5'}
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              Independent from chat · 30-day equivalent: {entitlements ? entitlements.search.monthlyEquivalent30d : 150}
            </div>
          </div>

          <div className="sheet" style={{ background: 'var(--bg-tint)' }}>
            <div className="field-label">Reset Schedule</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '15px', fontWeight: 700, marginTop: '4px' }}>
              <Clock size={16} aria-hidden="true" />
              <span>Midnight SAST (Africa/Johannesburg)</span>
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
              Unused daily allowances do not roll over. Failed requests never cost quota.
            </div>
          </div>
        </div>
      </Sheet>

      {/* Three Plan Cards */}
      <div className="grid-3" style={{ alignItems: 'stretch' }}>
        {plans.map((plan) => {
          const isCurrent = (entitlements?.planCode ?? 'free') === plan.planCode;
          const isStudent = plan.planCode === 'student';
          const studentVerified = entitlements?.studentVerificationStatus === 'approved';

          return (
            <article
              key={plan.planCode}
              className="sheet"
              style={{
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: '14px',
                borderColor: plan.planCode === 'plus' ? 'var(--accent)' : undefined,
              }}
            >
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <h3 style={{ fontSize: '19px', fontWeight: 800, margin: 0 }}>{plan.displayName}</h3>
                  {isCurrent && <span className="badge">Current Plan</span>}
                </div>
                <div style={{ fontSize: '28px', fontWeight: 800, margin: '8px 0 4px' }}>
                  {plan.priceZarFormatted}
                  <span style={{ fontSize: '14px', fontWeight: 500, color: 'var(--ink-secondary)' }}>
                    /month
                  </span>
                </div>
                <p style={{ fontSize: '13.5px', color: 'var(--ink-secondary)', margin: '0 0 12px' }}>
                  {plan.description}
                </p>

                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '7px', fontSize: '13.5px' }}>
                  <li style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <CheckCircle2 size={15} color="var(--emerald)" aria-hidden="true" />
                    <span>
                      <strong>{plan.dailyChatLimit}</strong> AI career messages/day ({plan.monthlyEquivalentChat30d}/30d)
                    </span>
                  </li>
                  <li style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <CheckCircle2 size={15} color="var(--emerald)" aria-hidden="true" />
                    <span>
                      <strong>{plan.dailySearchLimit}</strong> AI job searches/day ({plan.monthlyEquivalentSearch30d}/30d)
                    </span>
                  </li>
                  <li style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <ShieldCheck size={15} color="var(--emerald)" aria-hidden="true" />
                    <span>Unlimited manual search, filters, CV Studio &amp; tracker</span>
                  </li>
                  {isStudent && (
                    <li style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <GraduationCap size={15} color="var(--accent)" aria-hidden="true" />
                      <span>Requires approved student verification (annual renewal)</span>
                    </li>
                  )}
                </ul>

                <p style={{ fontSize: '12px', color: 'var(--ink-muted)', marginTop: '12px', lineHeight: 1.45 }}>
                  {plan.recurringTerms}
                </p>
              </div>

              <div>
                {plan.planCode === 'free' ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: '100%' }}
                    onClick={onOpenDiscover}
                  >
                    <span>Always Free — Search Jobs</span>
                  </button>
                ) : isStudent && signedInEmail && !studentVerified ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: '100%' }}
                    onClick={onOpenStudentVerification}
                  >
                    <GraduationCap size={15} aria-hidden="true" />
                    <span>Verify Student Status First</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className={plan.planCode === 'plus' ? 'btn-primary' : 'btn-secondary'}
                    style={{ width: '100%' }}
                    disabled={isCurrent || busyPlan === plan.planCode}
                    onClick={() => void handleSubscribe(plan.planCode as 'plus' | 'student')}
                  >
                    <Sparkles size={15} aria-hidden="true" />
                    <span>
                      {isCurrent
                        ? 'Active Plan'
                        : busyPlan === plan.planCode
                        ? 'Starting Paystack Checkout...'
                        : `Subscribe · ${plan.priceZarFormatted}/mo`}
                    </span>
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {/* Payment & Receipt History */}
      {signedInEmail && (
        <Sheet ariaLabel="Payment history and receipts">
          <h3 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '10px' }}>
            Payment History &amp; Receipts
          </h3>
          {payments.length === 0 ? (
            <p style={{ fontSize: '13.5px', color: 'var(--ink-secondary)', margin: 0 }}>
              No billing transactions yet. Subscriptions and receipts appear here after verified Paystack confirmation.
            </p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                <thead>
                  <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border)' }}>
                    <th style={{ padding: '8px' }}>Date</th>
                    <th style={{ padding: '8px' }}>Purpose</th>
                    <th style={{ padding: '8px' }}>Amount</th>
                    <th style={{ padding: '8px' }}>Status</th>
                    <th style={{ padding: '8px' }}>Receipt / Ref</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((tx) => (
                    <tr key={tx.id} style={{ borderBottom: '1px solid var(--border)' }}>
                      <td style={{ padding: '8px' }}>
                        {new Date(tx.created_at).toLocaleDateString()}
                      </td>
                      <td style={{ padding: '8px' }}>{tx.purpose}</td>
                      <td style={{ padding: '8px' }}>
                        R{(tx.amount_zar_cents / 100).toFixed(2)} {tx.currency}
                      </td>
                      <td style={{ padding: '8px' }}>{tx.status}</td>
                      <td style={{ padding: '8px' }} className="mono">
                        {tx.receipt_number || tx.reference}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Sheet>
      )}
    </div>
  );
}
