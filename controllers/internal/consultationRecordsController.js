/**
 * Webhook the consult service calls with AI-drafted consultation records.
 * Mounted in config/createApp.js with express.raw BEFORE express.json(), so the
 * signature is checked over the exact bytes that were signed.
 *
 * Never logs the body, field values or secrets. Records are written to their
 * own collection only: nothing here touches FirstConsultation, diet plans or
 * goals.
 */

const mongoose = require('mongoose');
const config = require('../../config/environment');
const { ConsultationSession, ConsultationConsent, ConsultationRecord } = require('../../models');
const { verifyConsultSignature } = require('../../utils/consultSignature');
const { validateConsultRecord } = require('../../utils/consultRecordValidator');
const { purgeAiContent } = require('../../utils/consultRecordPurge');

const HOST_SOURCE = 'host';

// How far the consult service's clock may run behind ours before genuinely
// post-grant AI content looks older than the grant. Only used when the session
// has a withdraw/re-grant history; see the pre-grant check below.
const SKEW_TOLERANCE_MS = 5 * 60 * 1000;

// Newest consent rows read for the run walk. A session has a handful of rows
// (one per answer or rejoin); if the limit is ever hit, the run start is taken
// as the oldest row read and the session is treated as having an earlier break
// (see `truncated`), which is the conservative side: it only ever drops more.
const CONSENT_ROWS_LIMIT = 500;

const isActiveYes = (row) => row.aiConsent === true && !row.withdrawnAt;

// Whether the latest consent row is an active yes. This is all the post-write
// re-check and the purge decision need, so it reads one row. The sort and its
// `_id` tiebreak are the same as the patient controller's, so both pick the
// same latest row.
async function aiConsentIsActive(sessionId) {
  const latest = await ConsultationConsent.findOne({ sessionId })
    .sort({ at: -1, _id: -1 })
    .select('aiConsent withdrawnAt')
    .lean();
  return Boolean(latest) && isActiveYes(latest);
}

// The session's AI consent state, or null when there is no active grant (the
// latest row is not an active yes). When active:
// - `since` is the start of the current continuous run of active-yes rows (an
//   unchanged-yes rejoin writes a new row but does not move it);
// - `breakAt` is when the row just before the run ended the previous grant: the
//   withdrawal time of a withdrawn row (when the patient asked for removal), or
//   the time of a "no" row; null when the run is the whole history;
// - `truncated` says the walk hit CONSENT_ROWS_LIMIT inside the run, so an
//   earlier break may exist that was not read.
async function activeConsentSince(sessionId) {
  const rows = await ConsultationConsent.find({ sessionId })
    .sort({ at: -1, _id: -1 })
    .limit(CONSENT_ROWS_LIMIT)
    .select('aiConsent withdrawnAt at')
    .lean();
  if (!rows.length || !isActiveYes(rows[0])) return null;
  let runEnd = 1;
  while (runEnd < rows.length && isActiveYes(rows[runEnd])) runEnd += 1;
  const breaking = runEnd < rows.length ? rows[runEnd] : null;
  return {
    since: rows[runEnd - 1].at,
    breakAt: breaking ? breaking.withdrawnAt || breaking.at : null,
    truncated: !breaking && rows.length === CONSENT_ROWS_LIMIT,
  };
}

// True when AI content saved at `savedAt` was generated before the current
// grant and must be stored host-only. Content saved at or before the break (the
// withdrawal or the "no") is always dropped. The consult service's clock may
// run behind ours, so content saved up to SKEW_TOLERANCE_MS before the re-grant
// is kept, but never content from before the break: the floor is the later of
// the two. A first grant (no break) and a missing savedAt are not checked.
function predatesGrant(consent, savedAt) {
  if (!savedAt || (consent.breakAt === null && !consent.truncated)) return false;
  const saved = savedAt.getTime();
  if (consent.breakAt !== null && saved <= new Date(consent.breakAt).getTime()) return true;
  return saved < new Date(consent.since).getTime() - SKEW_TOLERANCE_MS;
}

// The service sends the token identity (`user-<id>`); a bare id is tolerated.
const identityMatches = (claimed, prefix, id) => claimed === String(id) || claimed === `${prefix}-${id}`;

/**
 * Stores `doc` keyed by the consult service's own session id (unique), so each
 * consult `session_id` gets its own record even when several share one room.
 * A stored draft is replaced by a final, or by a draft whose `savedAt` is not
 * older than the stored one (a missing `savedAt` counts as not older); only
 * content fields are written, never the ids. A stored saved, reviewed or
 * discarded record is kept, and so is a draft that is newer than the incoming
 * one, so a repeat, a late or an out-of-order draft is a deliberate no-op. If a
 * concurrent insert wins the race (duplicate key), the stored record is
 * re-read and the same rules are applied to it. A duplicate key that matches no
 * stored record, or a stored draft whose session or patient or dietician ids
 * differ from the incoming ones, is thrown as a duplicate-key error; the
 * controller turns any duplicate key into a 503 so the consult service keeps
 * its copy and retries.
 */
async function upsertRecord(doc) {
  const { sessionId, patientId, dieticianId, ...content } = doc;
  const sameIds = (stored) =>
    String(stored.sessionId) === String(sessionId) &&
    String(stored.patientId) === String(patientId) &&
    String(stored.dieticianId) === String(dieticianId);
  const isOlderThan = (incoming, stored) => incoming && stored && new Date(incoming) < new Date(stored);

  // Resolves true when a stored draft exists (replaced or deliberately kept).
  const replaceDraft = async () => {
    const stored = await ConsultationRecord.findOne({ consultSessionId: doc.consultSessionId, state: 'draft' })
      .select('sessionId patientId dieticianId savedAt')
      .lean();
    if (!stored) return false;
    if (!sameIds(stored)) {
      throw Object.assign(new Error('Stored draft belongs to another consultation'), { code: 11000 });
    }
    if (!doc.final && isOlderThan(doc.savedAt, stored.savedAt)) return true;
    await ConsultationRecord.updateOne(
      { _id: stored._id, state: 'draft' },
      { $set: content },
      { runValidators: true }
    );
    return true;
  };

  if (await replaceDraft()) return;

  try {
    await ConsultationRecord.create(doc);
  } catch (err) {
    if (err.code !== 11000) throw err;
    const stored = await ConsultationRecord.findOne({ consultSessionId: doc.consultSessionId })
      .select('state')
      .lean();
    if (!stored) throw err;
    // Another delivery inserted a draft between our update and insert.
    if (stored.state === 'draft') await replaceDraft();
  }
}

/**
 * @route   POST /api/internal/consultation-records
 * @access  Signed by the consult service (X-Consult-Signature / X-Consult-Timestamp)
 */
exports.receiveConsultationRecord = async (req, res, next) => {
  try {
    const verified = verifyConsultSignature({
      secret: config.consult.webhookSecret,
      timestamp: req.headers['x-consult-timestamp'],
      signature: req.headers['x-consult-signature'],
      rawBody: req.body,
    });
    if (!verified) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(422).json({ success: false, message: 'Invalid record' });
    }
    const validated = validateConsultRecord(payload);
    if (!validated.ok) {
      return res.status(422).json({ success: false, message: `Invalid record: ${validated.error}` });
    }
    const record = validated.record;

    // Unknown or erased session: acknowledge so the consult service deletes
    // its copy; store nothing.
    const session = mongoose.Types.ObjectId.isValid(record.consultationId)
      ? await ConsultationSession.findById(record.consultationId).lean()
      : null;
    if (!session) {
      console.warn(`[consult] record for unknown consultation ${record.consultationId} dropped`);
      return res.status(204).end();
    }

    if (
      !identityMatches(record.clientIdentity, 'user', session.patientId) ||
      !identityMatches(record.dieticianIdentity, 'dietician', session.dieticianId)
    ) {
      return res.status(422).json({ success: false, message: 'Record does not match the consultation' });
    }

    // The stored consent decides, not the payload: no row, a "no" row or a
    // withdrawn row all mean host fields only.
    // After a withdrawal (or a "no") followed by a re-grant, content saved before
    // the current grant began (a delivery generated before the withdrawal that
    // arrives after the re-grant) is host-only too. savedAt is the consult
    // service's clock and the grant is ours, so the comparison is skipped when
    // the session has only ever been a continuous yes; otherwise content saved
    // at or before the withdrawal/"no" is dropped, and content saved more than
    // SKEW_TOLERANCE_MS before the re-grant is dropped (see predatesGrant). A
    // missing savedAt cannot be shown to be older, so it is treated as not
    // older (the same rule the draft precedence uses).
    const consent = await activeConsentSince(session._id);
    const consentActive = consent !== null;
    const generatedBeforeGrant = consentActive && predatesGrant(consent, record.savedAt);
    if (generatedBeforeGrant && record.aiConsent) {
      // The consult session id is signed input: JSON.stringify escapes newlines
      // so it cannot forge a log line.
      console.warn(
        `[consult] AI content of consultation ${JSON.stringify(record.consultationId)} (consult session ${JSON.stringify(record.sessionId)}) predates the consent grant, stored host-only`
      );
    }
    const aiAllowed = record.aiConsent && consentActive && !generatedBeforeGrant;

    // Without AI consent only what the dietician typed is kept.
    const fields = aiAllowed
      ? record.fields
      : record.fields.filter((f) => f.source === HOST_SOURCE);
    const keptKeys = new Set(fields.map((f) => f.key));

    try {
      await upsertRecord({
        sessionId: session._id,
        consultSessionId: record.sessionId,
        patientId: session.patientId,
        dieticianId: session.dieticianId,
        state: record.final ? 'saved' : 'draft',
        final: record.final,
        formVersion: record.formVersion,
        startedAt: record.startedAt,
        savedAt: record.savedAt,
        aiConsent: aiAllowed,
        fields,
        unconfirmedFields: record.unconfirmedFields.filter((k) => keptKeys.has(k)),
        receivedAt: new Date(),
      });
    } catch (err) {
      // The global handler would turn a duplicate key into a 400, which reads
      // as permanent. Answer a retryable 503 so the consult service keeps its copy.
      if (err.code !== 11000) throw err;
      return res.status(503).json({ success: false, message: 'Temporarily unavailable' });
    }

    // The patient may have withdrawn between the consent read and the write
    // above, when the withdrawal's purge found no AI content yet. Withdrawal
    // sets its flag before purging, so if the flag is not visible here the
    // withdrawal's purge runs after this write and removes the content.
    // The purge also runs when the stored consent was already inactive: a retry
    // after a failed re-check or purge finds the earlier saved record kept by
    // the upsert, and this removes its AI content. It depends on the stored
    // consent only, never on the payload's ai_consent: another consult session
    // in the same room may hold legitimately consented AI content.
    if (!consentActive || !(await aiConsentIsActive(session._id))) {
      await purgeAiContent(session._id);
    }

    // Patient erasure removes sessions first, then consents, then records, so the
    // session is gone before the records are. A delivery that read the session
    // before the erasure and wrote after it leaves a record for an erased
    // patient: if the session is gone, remove what this delivery wrote and still
    // acknowledge.
    if (!(await ConsultationSession.exists({ _id: session._id }))) {
      await ConsultationRecord.deleteMany({ sessionId: session._id, consultSessionId: record.sessionId });
    }

    return res.status(204).end();
  } catch (err) {
    return next(err);
  }
};
