import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Power,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  adminAction,
  fetchAdminAnalytics,
  fetchAdminQueues,
  type PromotionPackage,
  type SubscriptionPlanInfo,
} from '../services/platformApi';
import { SectionHeader, Sheet } from './ui/EditorialPrimitives';

export interface AdminControlCentreViewProps {
  signedInEmail: string | null;
  onOpenAccountSync: () => void;
}

export function AdminControlCentreView({
  signedInEmail,
  onOpenAccountSync,
}: AdminControlCentreViewProps) {
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [analytics, setAnalytics] = useState<Record<string, unknown> | null>(null);
  const [studentVerifs, setStudentVerifs] = useState<Array<Record<string, unknown>>>([]);
  const [employers, setEmployers] = useState<Array<Record<string, unknown>>>([]);
  const [batches, setBatches] = useState<Array<Record<string, unknown>>>([]);
  const [plans, setPlans] = useState<SubscriptionPlanInfo[]>([]);
  const [promos, setPromos] = useState<PromotionPackage[]>([]);
  const [auditLogs, setAuditLogs] = useState<Array<Record<string, unknown>>>([]);
  const [notice, setNotice] = useState<string | null>(null);

  // Partner creation form
  const [partnerName, setPartnerName] = useState('');
  const [partnerCategory, setPartnerCategory] = useState('training');
  const [partnerUrl, setPartnerUrl] = useState('');
  const [partnerDesc, setPartnerDesc] = useState('');

  const loadAdminData = useCallback(async () => {
    if (!signedInEmail) {
      setAuthorized(false);
      return;
    }
    const [anRes, qRes] = await Promise.all([fetchAdminAnalytics(), fetchAdminQueues()]);
    if (!anRes.ok || anRes.statusCode === 403 || anRes.statusCode === 401) {
      setAuthorized(false);
      setNotice(anRes.error || 'Administrator privileges required.');
      return;
    }
    setAuthorized(true);
    setAnalytics(anRes.analytics ?? null);
    setStudentVerifs(qRes.studentVerifications ?? []);
    setEmployers(qRes.employers ?? []);
    setBatches(qRes.pendingBatches ?? []);
    setPlans(qRes.plans ?? []);
    setPromos(qRes.promotionPricing ?? []);
    setAuditLogs(qRes.auditLogs ?? []);
  }, [signedInEmail]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      await loadAdminData();
    });
    return () => {
      active = false;
    };
  }, [loadAdminData]);

  const handleToggleKillSwitch = async (nextEnabled: boolean) => {
    const res = await adminAction('/api/admin/ai-settings', 'PUT', {
      aiEnabled: nextEnabled,
    });
    if (res.ok) {
      setNotice(nextEnabled ? 'Platform AI enabled globally.' : 'Emergency AI kill switch activated.');
      await loadAdminData();
    } else {
      setNotice(res.error || 'Failed to update AI settings.');
    }
  };

  const handleReviewStudent = async (id: string, decision: string) => {
    const res = await adminAction(`/api/admin/student-verifications/${encodeURIComponent(id)}/review`, 'POST', {
      decision,
      reviewNotes: `Reviewed via Admin Control Centre (${decision})`,
    });
    if (res.ok) {
      setNotice(`Student verification updated to ${decision}.`);
      await loadAdminData();
    } else {
      setNotice(res.error || 'Student review failed.');
    }
  };

  const handleReviewEmployer = async (id: string, decision: string) => {
    const res = await adminAction(`/api/admin/employers/${encodeURIComponent(id)}/review`, 'POST', {
      decision,
    });
    if (res.ok) {
      setNotice(`Employer verification updated to ${decision}.`);
      await loadAdminData();
    } else {
      setNotice(res.error || 'Employer review failed.');
    }
  };

  const handleReviewBatch = async (id: string, decision: 'approved' | 'rejected') => {
    const res = await adminAction(`/api/admin/bulk-batches/${encodeURIComponent(id)}/review`, 'POST', {
      decision,
    });
    if (res.ok) {
      setNotice(`Bulk batch ${decision}.`);
      await loadAdminData();
    } else {
      setNotice(res.error || 'Bulk batch review failed.');
    }
  };

  const handleAddPartner = async (e: FormEvent) => {
    e.preventDefault();
    const res = await adminAction('/api/admin/partners', 'POST', {
      name: partnerName,
      category: partnerCategory,
      destinationUrl: partnerUrl,
      description: partnerDesc,
    });
    if (res.ok) {
      setNotice(`Partner "${partnerName}" saved.`);
      setPartnerName('');
      setPartnerUrl('');
      setPartnerDesc('');
      await loadAdminData();
    } else {
      setNotice(res.error || 'Partner creation failed.');
    }
  };

  const usersStats = (analytics?.users as Record<string, number> | undefined) ?? {};
  const revStats = (analytics?.revenue as Record<string, number> | undefined) ?? {};
  const aiStats = (analytics?.ai as Record<string, unknown> | undefined) ?? {};
  const empStats = (analytics?.employers as Record<string, number> | undefined) ?? {};
  const sust = (analytics?.sustainability as Record<string, unknown> | undefined) ?? {};
  const sustCosts = (sust.costs as Record<string, number> | undefined) ?? {};
  const alerts = (analytics?.alerts as Array<{ severity: string; message: string }> | undefined) ?? [];

  return (
    <div className="page-container" style={{ maxWidth: '1320px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <SectionHeader
        kicker="RBAC Protected · Commercial & Sustainability Oversight"
        title="Administrator Control Centre"
        subtitle="Real-time user, subscription, employer, referral, and DeepSeek AI unit economics — separating gross revenue from operating costs, refunds, and AI API spend."
        actions={
          <button type="button" className="btn-secondary" onClick={() => void loadAdminData()}>
            <RefreshCw size={15} aria-hidden="true" />
            <span>Refresh Telemetry</span>
          </button>
        }
      />

      {notice && (
        <Sheet subtle ariaLabel="Admin notice">
          <div style={{ fontSize: '13.5px' }}>{notice}</div>
        </Sheet>
      )}

      {authorized === false ? (
        <Sheet ariaLabel="Administrator access restricted">
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
              <ShieldAlert size={20} color="var(--accent)" aria-hidden="true" />
              <div>
                <strong>Administrator access required.</strong>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                  Sign in with an account configured in <code>HUNTGRID_ADMIN_EMAILS</code> or assigned
                  the server-side <code>admin</code> role.
                </div>
              </div>
            </div>
            {!signedInEmail && (
              <button type="button" className="btn-primary" onClick={onOpenAccountSync}>
                <span>Sign In</span>
              </button>
            )}
          </div>
        </Sheet>
      ) : (
        <>
          {alerts.length > 0 && (
            <Sheet ariaLabel="Spending and reliability alerts">
              {alerts.map((a, idx) => (
                <div key={idx} style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13.5px' }}>
                  <AlertTriangle size={16} color="var(--accent)" aria-hidden="true" />
                  <span>
                    <strong>[{a.severity.toUpperCase()}]</strong> {a.message}
                  </span>
                </div>
              ))}
            </Sheet>
          )}

          {/* Top KPI Grid */}
          <div className="grid-3">
            <Sheet ariaLabel="User analytics">
              <div className="field-label">Users &amp; Subscribers</div>
              <div style={{ fontSize: '22px', fontWeight: 800 }}>
                {usersStats.totalRegistered ?? 0} total · {usersStats.payingSubscribers ?? 0} paying
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '6px' }}>
                Free: {usersStats.freeUsers ?? 0} · Plus: {usersStats.plusSubscribers ?? 0} · Student:{' '}
                {usersStats.studentSubscribers ?? 0}
                <br />
                DAU: {usersStats.dailyActiveUsers ?? 0} · MAU: {usersStats.monthlyActiveUsers ?? 0} ·
                Conversion: {usersStats.freeToPaidConversionRate ?? 0}%
              </div>
            </Sheet>

            <Sheet ariaLabel="Revenue and contribution analytics">
              <div className="field-label">Revenue vs Contribution (ZAR)</div>
              <div style={{ fontSize: '22px', fontWeight: 800 }}>
                Gross R{(revStats.grossRevenueZar ?? 0).toFixed(2)} · MRR R{(revStats.mrrZar ?? 0).toFixed(2)}
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '6px' }}>
                Subscriptions: R{(revStats.subscriptionRevenueZar ?? 0).toFixed(2)} · Employers: R
                {(revStats.employerRevenueZar ?? 0).toFixed(2)} · Referrals: R
                {(revStats.referralCommissionsZar ?? 0).toFixed(2)}
                <br />
                Refunds: R{(revStats.refundsZar ?? 0).toFixed(2)} · Operating Costs: R
                {(sustCosts.totalOperatingCostsZar ?? 0).toFixed(2)} ·{' '}
                <strong>
                  Est. Contribution: R{Number(sust.estimatedContributionZar ?? 0).toFixed(2)}
                </strong>
              </div>
            </Sheet>

            <Sheet ariaLabel="AI spending and kill switch">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div className="field-label">DeepSeek AI Cost &amp; Kill Switch</div>
                <button
                  type="button"
                  className={aiStats.aiEnabled ? 'btn-secondary' : 'btn-primary'}
                  onClick={() => void handleToggleKillSwitch(!aiStats.aiEnabled)}
                >
                  <Power size={13} aria-hidden="true" />
                  <span>{aiStats.aiEnabled ? 'Disable AI Globally' : 'Re-Enable AI'}</span>
                </button>
              </div>
              <div style={{ fontSize: '20px', fontWeight: 800, marginTop: '6px' }}>
                R{Number(aiStats.estimatedSpendZar ?? 0).toFixed(4)} ({String(aiStats.totalRequests ?? 0)} reqs)
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                Tokens: {String(aiStats.totalInputTokens ?? 0)} in / {String(aiStats.totalOutputTokens ?? 0)} out
                <br />
                Cost/Active User: R{Number(aiStats.costPerActiveUserZar ?? 0).toFixed(4)} ·
                Employers: {empStats.verifiedEmployers ?? 0}/{empStats.registeredEmployers ?? 0} verified
              </div>
            </Sheet>
          </div>

          {/* Review Queues */}
          <div className="grid-2" style={{ alignItems: 'start' }}>
            <Sheet ariaLabel="Student verification review queue">
              <h3 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '10px' }}>
                Student Verification Queue ({studentVerifs.length})
              </h3>
              {studentVerifs.length === 0 ? (
                <p style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>No student submissions.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {studentVerifs.map((v) => (
                    <div key={String(v.id)} style={{ padding: '10px', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', fontSize: '13px' }}>
                      <div>
                        <strong>{String(v.institution_name)}</strong> · {String(v.email || v.user_id)} ·{' '}
                        <span className="badge">{String(v.status)}</span>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', margin: '4px 0 8px' }}>
                        Evidence: {String(v.evidence_type)} {v.file_name ? `(${String(v.file_name)})` : ''}
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <button type="button" className="chip" onClick={() => void handleReviewStudent(String(v.id), 'approved')}>
                          Approve (1 Year)
                        </button>
                        <button type="button" className="chip" onClick={() => void handleReviewStudent(String(v.id), 'requires_resubmission')}>
                          Request Resubmission
                        </button>
                        <button type="button" className="chip" onClick={() => void handleReviewStudent(String(v.id), 'rejected')}>
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Sheet>

            <Sheet ariaLabel="Employer and bulk batch review queue">
              <h3 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '10px' }}>
                Employers ({employers.length}) &amp; Bulk Batches ({batches.length})
              </h3>
              {employers.map((emp) => (
                <div key={String(emp.id)} style={{ padding: '10px', marginBottom: '8px', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', fontSize: '13px' }}>
                  <div>
                    <strong>{String(emp.company_name)}</strong> ·{' '}
                    <span className="badge">{String(emp.verification_status)}</span>
                  </div>
                  {Boolean(emp.verification_evidence_notes) && (
                    <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', margin: '4px 0' }}>
                      Evidence: {String(emp.verification_evidence_notes)}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                    <button type="button" className="chip" onClick={() => void handleReviewEmployer(String(emp.id), 'verified')}>
                      <ShieldCheck size={11} aria-hidden="true" />
                      <span>Verify Employer</span>
                    </button>
                    <button type="button" className="chip" onClick={() => void handleReviewEmployer(String(emp.id), 'rejected')}>
                      Reject
                    </button>
                  </div>
                </div>
              ))}

              {batches.map((b) => (
                <div key={String(b.id)} style={{ padding: '10px', marginBottom: '8px', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', fontSize: '13px' }}>
                  <div>
                    Bulk Batch <span className="mono">{String(b.id).slice(0, 12)}</span> ·{' '}
                    <span className="badge">{String(b.status)}</span> ({String(b.accepted_rows)} accepted)
                  </div>
                  {b.status === 'pending_approval' && (
                    <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                      <button type="button" className="chip" onClick={() => void handleReviewBatch(String(b.id), 'approved')}>
                        Approve &amp; Publish
                      </button>
                      <button type="button" className="chip" onClick={() => void handleReviewBatch(String(b.id), 'rejected')}>
                        Reject Batch
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </Sheet>
          </div>

          {/* Configured Plans, Promotions & Add Partner */}
          <div className="grid-2" style={{ alignItems: 'start' }}>
            <Sheet ariaLabel="Add referral partner">
              <h3 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '10px' }}>
                Add Career / Training Partner
              </h3>
              <form onSubmit={(e) => void handleAddPartner(e)} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <input className="input-control" required placeholder="Partner name" value={partnerName} onChange={(e) => setPartnerName(e.target.value)} />
                <select className="select-control" value={partnerCategory} onChange={(e) => setPartnerCategory(e.target.value)}>
                  <option value="training">Training Provider</option>
                  <option value="online_learning">Online Learning</option>
                  <option value="certification">Certification Provider</option>
                  <option value="skills_assessment">Skills Assessment</option>
                  <option value="cv_service">CV Service</option>
                  <option value="career_development">Career Development</option>
                  <option value="recruitment_agency">Recruitment Agency</option>
                </select>
                <input className="input-control" required placeholder="Approved referral URL (https://...)" value={partnerUrl} onChange={(e) => setPartnerUrl(e.target.value)} />
                <textarea className="textarea-control" rows={2} placeholder="Short transparent description" value={partnerDesc} onChange={(e) => setPartnerDesc(e.target.value)} />
                <button type="submit" className="btn-primary">Save Partner</button>
              </form>
            </Sheet>

            <Sheet ariaLabel="Active pricing and audit log">
              <h3 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '8px' }}>
                <BarChart3 size={16} aria-hidden="true" /> Active ZAR Plans &amp; Audit Log
              </h3>
              <div style={{ fontSize: '12.5px', marginBottom: '10px' }}>
                {plans.map((p) => (
                  <div key={p.planCode}>
                    <strong>{p.displayName}:</strong> {p.priceZarFormatted}/mo ({p.dailyChatLimit} chat / {p.dailySearchLimit} search daily)
                  </div>
                ))}
                {promos.map((pr) => (
                  <div key={pr.promotionType}>
                    <strong>{pr.label}:</strong> {pr.priceZarFormatted}
                  </div>
                ))}
              </div>
              <div className="field-label">Recent Admin Audit Log ({auditLogs.length})</div>
              <div style={{ maxHeight: '160px', overflowY: 'auto', fontSize: '12px' }}>
                {auditLogs.slice(0, 15).map((log) => (
                  <div key={String(log.id)} style={{ padding: '3px 0', borderBottom: '1px solid var(--border)' }}>
                    <strong>{String(log.action)}</strong> on {String(log.target_type)} ({String(log.target_id).slice(0, 14)}) ·{' '}
                    {new Date(String(log.created_at)).toLocaleString()}
                  </div>
                ))}
              </div>
            </Sheet>
          </div>
        </>
      )}
    </div>
  );
}
