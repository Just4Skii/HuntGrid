import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  FileCheck2,
  GraduationCap,
  Lock,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  deleteStudentDocument,
  fetchStudentVerification,
  submitStudentVerification,
  type StudentVerificationPayload,
} from '../services/platformApi';
import { SectionHeader, Sheet } from './ui/EditorialPrimitives';

export interface StudentVerificationViewProps {
  signedInEmail: string | null;
  onOpenAccountSync: () => void;
  onOpenPricing: () => void;
}

export function StudentVerificationView({
  signedInEmail,
  onOpenAccountSync,
  onOpenPricing,
}: StudentVerificationViewProps) {
  const [data, setData] = useState<StudentVerificationPayload | null>(null);
  const [institutionName, setInstitutionName] = useState('');
  const [studentNumber, setStudentNumber] = useState('');
  const [institutionEmail, setInstitutionEmail] = useState('');
  const [evidenceType, setEvidenceType] = useState('registration_letter');
  const [fileMeta, setFileMeta] = useState<{
    fileName: string;
    mimeType: string;
    fileBase64: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!signedInEmail) {
      setData(null);
      return;
    }
    const res = await fetchStudentVerification();
    if (res.ok) {
      setData(res);
    }
  }, [signedInEmail]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      await loadStatus();
    });
    return () => {
      active = false;
    };
  }, [loadStatus]);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setFileMeta(null);
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setMessage('File must be 5 MB or smaller (PDF, JPG, or PNG).');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      setFileMeta({
        fileName: file.name,
        mimeType: file.type || 'application/pdf',
        fileBase64: base64,
      });
      setMessage(null);
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!signedInEmail) {
      onOpenAccountSync();
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const res = await submitStudentVerification({
        institutionName,
        studentNumber,
        institutionEmail,
        evidenceType,
        fileName: fileMeta?.fileName,
        mimeType: fileMeta?.mimeType,
        fileBase64: fileMeta?.fileBase64,
      });
      if (res.ok) {
        setData(res);
        setMessage(
          'Submitted for administrator review. Student discount eligibility activates only after review approval.'
        );
      } else {
        setMessage(res.error || 'Submission failed.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDoc = async () => {
    setBusy(true);
    try {
      const res = await deleteStudentDocument();
      if (res.ok) {
        setMessage('Uploaded verification file deleted from private storage.');
        await loadStatus();
      }
    } finally {
      setBusy(false);
    }
  };

  const statusLabel = data?.status ?? 'not_submitted';

  return (
    <div className="page-container" style={{ maxWidth: '1040px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <SectionHeader
        kicker="HuntGrid Student · R29.99/month (Verified Students)"
        title="Student Verification"
        subtitle="Verify current enrollment to qualify for the discounted R29.99/month HuntGrid Student plan (20 AI messages + 10 AI searches daily). Buying a student plan never affects hiring priority and does not guarantee employment."
        actions={
          <button type="button" className="btn-secondary" onClick={onOpenPricing}>
            <span>Back to Plans</span>
          </button>
        }
      />

      <Sheet subtle ariaLabel="POPIA privacy and document handling notice">
        <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', fontSize: '13.5px' }}>
          <Lock size={17} color="var(--emerald)" style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
          <div>
            <strong>POPIA Document Handling Notice:</strong> Uploaded student cards, registration
            letters, or enrollment proofs are stored in private, access-restricted storage solely to
            verify discount eligibility. They are <strong>never published</strong>,{' '}
            <strong>never shared with employers</strong>, and{' '}
            <strong>never sent to DeepSeek or any AI provider</strong>. Verification renews annually,
            and you may delete your uploaded file once reviewed.
          </div>
        </div>
      </Sheet>

      {!signedInEmail ? (
        <Sheet ariaLabel="Sign in required for student verification">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
            <div>
              <h3 style={{ fontSize: '17px', fontWeight: 700, margin: '0 0 4px' }}>
                Sign in to submit student verification
              </h3>
              <p style={{ fontSize: '13.5px', color: 'var(--ink-secondary)', margin: 0 }}>
                Your verification status is securely tied to your HuntGrid account.
              </p>
            </div>
            <button type="button" className="btn-primary" onClick={onOpenAccountSync}>
              <span>Sign In / Register</span>
            </button>
          </div>
        </Sheet>
      ) : (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          <Sheet ariaLabel="Student verification submission form">
            <h3 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '12px' }}>
              Submit Enrollment Evidence
            </h3>
            {message && (
              <div
                style={{
                  padding: '10px 12px',
                  marginBottom: '12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-tint)',
                  border: '1px solid var(--border)',
                  fontSize: '13px',
                }}
              >
                {message}
              </div>
            )}

            <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <label htmlFor="sv-institution" className="field-label">
                  University / TVET College / Institution Name
                </label>
                <input
                  id="sv-institution"
                  className="input-control"
                  required
                  placeholder="e.g. Durban University of Technology, UCT, UNISA, TVET College"
                  value={institutionName}
                  onChange={(e) => setInstitutionName(e.target.value)}
                />
              </div>

              <div>
                <label htmlFor="sv-evidence-type" className="field-label">
                  Evidence Type (university email is optional, not mandatory)
                </label>
                <select
                  id="sv-evidence-type"
                  className="select-control"
                  value={evidenceType}
                  onChange={(e) => setEvidenceType(e.target.value)}
                >
                  <option value="registration_letter">Current Registration Letter</option>
                  <option value="student_card">Current Student Card</option>
                  <option value="enrollment_document">Official Enrollment Document</option>
                  <option value="university_email">Institutional Email Address</option>
                  <option value="other_approved">Other Official Institutional Proof</option>
                </select>
              </div>

              <div>
                <label htmlFor="sv-student-num" className="field-label">
                  Student Number (optional — stored masked)
                </label>
                <input
                  id="sv-student-num"
                  className="input-control"
                  placeholder="Optional reference"
                  value={studentNumber}
                  onChange={(e) => setStudentNumber(e.target.value)}
                />
              </div>

              <div>
                <label htmlFor="sv-inst-email" className="field-label">
                  Institutional Email (required only if verifying via email)
                </label>
                <input
                  id="sv-inst-email"
                  type="email"
                  className="input-control"
                  placeholder="student@institution.ac.za"
                  value={institutionEmail}
                  onChange={(e) => setInstitutionEmail(e.target.value)}
                />
              </div>

              {evidenceType !== 'university_email' && (
                <div>
                  <label htmlFor="sv-file" className="field-label">
                    Upload Evidence Document (PDF, JPG, or PNG · Max 5 MB)
                  </label>
                  <input
                    id="sv-file"
                    type="file"
                    accept="application/pdf,image/jpeg,image/png"
                    onChange={handleFileChange}
                  />
                  {fileMeta && (
                    <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                      Selected: {fileMeta.fileName}
                    </div>
                  )}
                </div>
              )}

              <button type="submit" className="btn-primary" disabled={busy}>
                <Upload size={15} aria-hidden="true" />
                <span>{busy ? 'Submitting...' : 'Submit for Review'}</span>
              </button>
            </form>
          </Sheet>

          <Sheet ariaLabel="Current verification status and history">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' }}>
              <h3 style={{ fontSize: '17px', fontWeight: 700, margin: 0 }}>Current Status</h3>
              <span className="badge">
                <GraduationCap size={12} aria-hidden="true" />
                <span>{statusLabel.replace(/_/g, ' ')}</span>
              </span>
            </div>

            {data?.verification ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '13.5px' }}>
                <div>
                  <strong>Institution:</strong> {data.verification.institutionName}
                </div>
                <div>
                  <strong>Evidence Type:</strong> {data.verification.evidenceType.replace(/_/g, ' ')}
                </div>
                {data.verification.expiresAt && (
                  <div>
                    <strong>Valid Until (Annual Reverification):</strong>{' '}
                    {new Date(data.verification.expiresAt).toLocaleDateString()}
                  </div>
                )}
                {data.verification.reviewNotes && (
                  <div>
                    <strong>Reviewer Note:</strong> {data.verification.reviewNotes}
                  </div>
                )}

                {data.eligibleForStudentPlan && (
                  <button type="button" className="btn-primary" onClick={onOpenPricing}>
                    <ShieldCheck size={15} aria-hidden="true" />
                    <span>Continue to HuntGrid Student (R29.99/mo)</span>
                  </button>
                )}

                {data.verification.hasStoredDocument && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => void handleDeleteDoc()}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>Delete Uploaded Document (POPIA)</span>
                  </button>
                )}
              </div>
            ) : (
              <p style={{ fontSize: '13.5px', color: 'var(--ink-secondary)' }}>
                No submission on file yet. Uploading a document places your request in{' '}
                <strong>Pending Review</strong> — accounts are never auto-approved without verification.
              </p>
            )}

            {data?.history && data.history.length > 0 && (
              <div style={{ marginTop: '16px', paddingTop: '12px', borderTop: '1px solid var(--border)' }}>
                <div className="field-label">Verification History</div>
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12.5px' }}>
                  {data.history.map((h, i) => (
                    <li key={`${h.created_at}-${i}`} style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <FileCheck2 size={13} aria-hidden="true" />
                      <span>
                        <strong>{h.new_status.replace(/_/g, ' ')}</strong> · {new Date(h.created_at).toLocaleString()}
                        {h.notes ? ` — ${h.notes}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Sheet>
        </div>
      )}
    </div>
  );
}
