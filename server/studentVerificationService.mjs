import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getStudentEligibility } from './quotaService.mjs';

const ALLOWED_EVIDENCE_TYPES = new Set([
  'student_card',
  'registration_letter',
  'enrollment_document',
  'university_email',
  'other_approved',
]);

const ALLOWED_MIME_TYPES = new Map([
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
]);

const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024; // 5 MB
const ANNUAL_VALIDITY_DAYS = 365;

function maskStudentNumber(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(clean.length - 4, 8))}${clean.slice(-4)}`;
}

export function createStudentVerificationService(store) {
  const { db, dbPath } = store;
  const docsBaseDir =
    dbPath === ':memory:'
      ? null
      : path.join(path.dirname(dbPath), 'private_student_docs');

  // In-memory store used only when SQLite runs in `:memory:` mode (unit tests)
  const memoryDocs = new Map();

  function savePrivateDocument(userId, ext, buffer) {
    const docId = `${crypto.randomUUID()}.${ext}`;
    if (!docsBaseDir) {
      const key = `memory://student_docs/${userId}/${docId}`;
      memoryDocs.set(key, buffer);
      return key;
    }
    const userDir = path.join(docsBaseDir, userId);
    fs.mkdirSync(userDir, { recursive: true });
    const fullPath = path.join(userDir, docId);
    fs.writeFileSync(fullPath, buffer, { mode: 0o600 });
    return fullPath;
  }

  function removePrivateDocument(storagePath) {
    if (!storagePath) return;
    if (storagePath.startsWith('memory://')) {
      memoryDocs.delete(storagePath);
      return;
    }
    try {
      if (fs.existsSync(storagePath)) {
        fs.unlinkSync(storagePath);
      }
    } catch {
      // Ignore filesystem errors during cleanup
    }
  }

  function submitVerification({
    userId,
    institutionName,
    studentNumber = '',
    institutionEmail = '',
    evidenceType,
    fileName = '',
    mimeType = '',
    fileBase64 = '',
    now = new Date(),
  }) {
    const cleanInstitution = String(institutionName ?? '').trim();
    if (cleanInstitution.length < 2 || cleanInstitution.length > 140) {
      const err = new Error('Institution name must be between 2 and 140 characters.');
      err.statusCode = 400;
      throw err;
    }
    if (!ALLOWED_EVIDENCE_TYPES.has(evidenceType)) {
      const err = new Error(`Unsupported evidence type: ${String(evidenceType)}`);
      err.statusCode = 400;
      throw err;
    }

    const cleanInstEmail = String(institutionEmail ?? '').trim().toLowerCase();
    if (evidenceType === 'university_email') {
      if (!cleanInstEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanInstEmail)) {
        const err = new Error('A valid institutional email address is required for email verification.');
        err.statusCode = 400;
        throw err;
      }
    }

    let storagePath = null;
    let safeFileName = '';
    let safeMime = '';
    let fileSizeBytes = 0;

    if (fileBase64) {
      const ext = ALLOWED_MIME_TYPES.get(String(mimeType).toLowerCase());
      if (!ext) {
        const err = new Error('Only PDF, JPG, and PNG student evidence files are accepted.');
        err.statusCode = 400;
        throw err;
      }
      const buffer = Buffer.from(String(fileBase64), 'base64');
      if (buffer.length === 0 || buffer.length > MAX_EVIDENCE_BYTES) {
        const err = new Error('Uploaded student evidence must be between 1 byte and 5 MB.');
        err.statusCode = 400;
        throw err;
      }
      storagePath = savePrivateDocument(userId, ext, buffer);
      safeFileName = path.basename(String(fileName || `evidence.${ext}`)).slice(0, 120);
      safeMime = String(mimeType).toLowerCase();
      fileSizeBytes = buffer.length;
    } else if (evidenceType !== 'university_email') {
      const err = new Error(
        'Please attach a PDF, JPG, or PNG copy of your student card, registration letter, or enrollment document.'
      );
      err.statusCode = 400;
      throw err;
    }

    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const existing = db
      .prepare(`SELECT id, status, storage_path FROM student_verifications WHERE user_id = ?`)
      .get(userId);

    if (existing?.storage_path) {
      removePrivateDocument(existing.storage_path);
    }

    const verificationId = existing?.id ?? `stv_${crypto.randomUUID()}`;
    const maskedNumber = maskStudentNumber(studentNumber);

    db.exec('BEGIN IMMEDIATE');
    try {
      // NEVER auto-approve on upload; always enters pending_review
      db.prepare(`
        INSERT INTO student_verifications (
          id, user_id, institution_name, student_number_masked, institution_email,
          evidence_type, storage_path, file_name, mime_type, file_size_bytes,
          status, submitted_at, reviewed_by, reviewed_at, review_notes,
          expires_at, document_deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, NULL, NULL, '', NULL, NULL, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          institution_name = excluded.institution_name,
          student_number_masked = excluded.student_number_masked,
          institution_email = excluded.institution_email,
          evidence_type = excluded.evidence_type,
          storage_path = excluded.storage_path,
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          file_size_bytes = excluded.file_size_bytes,
          status = 'pending_review',
          submitted_at = excluded.submitted_at,
          reviewed_by = NULL,
          reviewed_at = NULL,
          review_notes = '',
          expires_at = NULL,
          document_deleted_at = NULL,
          updated_at = excluded.updated_at
      `).run(
        verificationId,
        userId,
        cleanInstitution,
        maskedNumber,
        cleanInstEmail,
        evidenceType,
        storagePath,
        safeFileName,
        safeMime,
        fileSizeBytes,
        nowIso,
        nowIso,
        nowIso
      );

      db.prepare(`
        INSERT INTO student_verification_history (
          verification_id, user_id, previous_status, new_status, actor_user_id, notes, created_at
        ) VALUES (?, ?, ?, 'pending_review', ?, 'Submitted for administrator review', ?)
      `).run(verificationId, userId, existing?.status ?? 'not_submitted', userId, nowIso);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (storagePath) removePrivateDocument(storagePath);
      throw err;
    }

    return getUserVerificationStatus(userId, now);
  }

  function getUserVerificationStatus(userId, now = new Date()) {
    // Triggers expiry check if approved past expires_at
    const eligibility = getStudentEligibility(db, userId, now);
    const row = db
      .prepare(`
        SELECT id, user_id, institution_name, student_number_masked, institution_email,
               evidence_type, file_name, mime_type, file_size_bytes, status,
               submitted_at, reviewed_at, review_notes, expires_at, document_deleted_at, updated_at
        FROM student_verifications WHERE user_id = ?
      `)
      .get(userId);

    const history = row
      ? db
          .prepare(`
            SELECT previous_status, new_status, notes, created_at
            FROM student_verification_history
            WHERE verification_id = ?
            ORDER BY id DESC
            LIMIT 20
          `)
          .all(row.id)
      : [];

    return {
      status: row ? eligibility.status : 'not_submitted',
      eligibleForStudentPlan: eligibility.eligible,
      verification: row
        ? {
            id: row.id,
            institutionName: row.institution_name,
            studentNumberMasked: row.student_number_masked,
            institutionEmail: row.institution_email,
            evidenceType: row.evidence_type,
            fileName: row.file_name,
            hasStoredDocument: Boolean(row.file_name && !row.document_deleted_at),
            status: eligibility.status,
            submittedAt: row.submitted_at,
            reviewedAt: row.reviewed_at,
            reviewNotes: row.review_notes,
            expiresAt: row.expires_at,
            documentDeletedAt: row.document_deleted_at,
            updatedAt: row.updated_at,
          }
        : null,
      history,
      popiaNotice:
        'Student verification files are stored privately solely to verify eligibility for the R29.99/month student discount. They are never published, never shared with employers, and never sent to DeepSeek or any AI provider. You may delete your uploaded evidence document after review.',
    };
  }

  function deleteUserDocument(userId, now = new Date()) {
    const row = db
      .prepare(`SELECT id, storage_path FROM student_verifications WHERE user_id = ?`)
      .get(userId);
    if (!row) {
      return { ok: true, deleted: false };
    }
    if (row.storage_path) {
      removePrivateDocument(row.storage_path);
    }
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    db.prepare(`
      UPDATE student_verifications
      SET storage_path = NULL, document_deleted_at = ?, updated_at = ?
      WHERE id = ?
    `).run(nowIso, nowIso, row.id);
    return { ok: true, deleted: true, documentDeletedAt: nowIso };
  }

  function canAccessDocument({ requesterUserId, requesterRole, verificationId }) {
    const row = db
      .prepare(`SELECT id, user_id, storage_path, file_name, mime_type FROM student_verifications WHERE id = ?`)
      .get(verificationId);
    if (!row) return { allowed: false, statusCode: 404, error: 'Verification record not found.' };
    if (row.user_id !== requesterUserId && requesterRole !== 'admin') {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Unauthorized access to private student verification document.',
      };
    }
    return { allowed: true, row };
  }

  function adminListVerifications(statusFilter = 'all') {
    const rows =
      statusFilter && statusFilter !== 'all'
        ? db
            .prepare(`
              SELECT v.id, v.user_id, u.email, u.display_name, v.institution_name,
                     v.student_number_masked, v.institution_email, v.evidence_type,
                     v.file_name, v.mime_type, v.file_size_bytes, v.status,
                     v.submitted_at, v.reviewed_at, v.review_notes, v.expires_at, v.document_deleted_at
              FROM student_verifications v
              LEFT JOIN users u ON u.user_id = v.user_id
              WHERE v.status = ?
              ORDER BY v.submitted_at DESC
            `)
            .all(statusFilter)
        : db
            .prepare(`
              SELECT v.id, v.user_id, u.email, u.display_name, v.institution_name,
                     v.student_number_masked, v.institution_email, v.evidence_type,
                     v.file_name, v.mime_type, v.file_size_bytes, v.status,
                     v.submitted_at, v.reviewed_at, v.review_notes, v.expires_at, v.document_deleted_at
              FROM student_verifications v
              LEFT JOIN users u ON u.user_id = v.user_id
              ORDER BY v.submitted_at DESC
            `)
            .all();
    return rows;
  }

  function adminReviewVerification({
    adminUserId,
    verificationId,
    decision,
    reviewNotes = '',
    deleteDocumentAfterReview = false,
    now = new Date(),
  }) {
    const allowedDecisions = new Set([
      'approved',
      'rejected',
      'requires_resubmission',
      'expired',
    ]);
    if (!allowedDecisions.has(decision)) {
      const err = new Error(`Invalid review decision: ${String(decision)}`);
      err.statusCode = 400;
      throw err;
    }

    const row = db
      .prepare(`SELECT * FROM student_verifications WHERE id = ?`)
      .get(verificationId);
    if (!row) {
      const err = new Error('Student verification record not found.');
      err.statusCode = 404;
      throw err;
    }

    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const expiresAtIso =
      decision === 'approved'
        ? new Date(nowDate.getTime() + ANNUAL_VALIDITY_DAYS * 86_400_000).toISOString()
        : null;

    if (deleteDocumentAfterReview && row.storage_path) {
      removePrivateDocument(row.storage_path);
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE student_verifications
        SET status = ?,
            reviewed_by = ?,
            reviewed_at = ?,
            review_notes = ?,
            expires_at = ?,
            storage_path = CASE WHEN ? = 1 THEN NULL ELSE storage_path END,
            document_deleted_at = CASE WHEN ? = 1 THEN ? ELSE document_deleted_at END,
            updated_at = ?
        WHERE id = ?
      `).run(
        decision,
        adminUserId,
        nowIso,
        String(reviewNotes ?? '').slice(0, 500),
        expiresAtIso,
        deleteDocumentAfterReview ? 1 : 0,
        deleteDocumentAfterReview ? 1 : 0,
        nowIso,
        nowIso,
        verificationId
      );

      db.prepare(`
        INSERT INTO student_verification_history (
          verification_id, user_id, previous_status, new_status, actor_user_id, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        verificationId,
        row.user_id,
        row.status,
        decision,
        adminUserId,
        String(reviewNotes ?? '').slice(0, 500),
        nowIso
      );

      db.prepare(`
        INSERT INTO admin_audit_logs (actor_user_id, action, target_type, target_id, details_json, created_at)
        VALUES (?, 'review_student_verification', 'student_verification', ?, ?, ?)
      `).run(
        adminUserId,
        verificationId,
        JSON.stringify({ userId: row.user_id, decision, expiresAtIso }),
        nowIso
      );

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return getUserVerificationStatus(row.user_id, nowDate);
  }

  return {
    submitVerification,
    getUserVerificationStatus,
    deleteUserDocument,
    canAccessDocument,
    adminListVerifications,
    adminReviewVerification,
  };
}
