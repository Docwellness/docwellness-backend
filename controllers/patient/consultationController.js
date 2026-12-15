/**
 * Patient side of video consultations: the current open session, the AI
 * consent text, joining a session and withdrawing AI note-taking consent.
 * Nothing here reads or writes User.status.patientConsented or any
 * FirstConsultation document (separate consent, see the
 * video-consultation-ai-notetaker change).
 */

const config = require('../../config/environment');
const {
  ConsultationSession,
  ConsultationConsent,
  DietPlanRequest,
  User,
} = require('../../models');
const ApiError = require('../../utils/api-error');
const asyncHandler = require('../../utils/async-handler');
const { requestRoomToken, ConsultServiceError } = require('../../utils/consultClient');
const { purgeAiContent } = require('../../utils/consultRecordPurge');
const { CONSENT_TEXT_VERSION, getConsentText } = require('../../utils/consultationConsentText');
const {
  JOIN_REFUSAL_MESSAGES,
  dieticianIsAssigned,
  joinRefusalReason,
  unexpiredCutoff,
} = require('../../utils/consultationSession');

/**
 * @route   GET /api/patient/consultations/ai-consent-text
 * @access  Private (Patient)
 */
exports.getAiConsentText = asyncHandler(async (req, res) => {
  res.status(200).json({
    success: true,
    data: { ...getConsentText(), aiEnabled: config.consult.aiEnabled },
  });
});

/**
 * @desc    The patient's open, unexpired session, or null.
 * @route   GET /api/patient/consultations/current
 * @access  Private (Patient)
 */
exports.getCurrentConsultation = asyncHandler(async (req, res) => {
  // Only sessions of a dietician the patient is still assigned to.
  const assignedDieticianIds = await DietPlanRequest.distinct('dieticianId', { patient: req.user._id });
  const session = await ConsultationSession.findOne({
    patientId: req.user._id,
    dieticianId: { $in: assignedDieticianIds },
    status: 'open',
    scheduledAt: { $gt: unexpiredCutoff() },
  })
    .sort({ scheduledAt: -1 })
    .lean();

  if (!session) {
    return res.status(200).json({ success: true, data: null });
  }

  const dietician = await User.findById(session.dieticianId).select('profile.fullName').lean();
  res.status(200).json({
    success: true,
    data: {
      id: session._id,
      status: session.status,
      scheduledAt: session.scheduledAt,
      dietician: { id: session.dieticianId, name: dietician?.profile?.fullName || null },
    },
  });
});

/**
 * @desc    Issue connection details for the patient's own session. The
 *          consent row is written before the token request, so a token never
 *          exists without its consent record; a retry after a failed token
 *          call writes a newer row, and the latest row per session wins.
 * @route   POST /api/patient/consultations/:id/join
 * @access  Private (Patient)
 * @body    { ai_consent?: boolean } - only `true` while the AI switch is on
 *          enables AI notes. An explicit answer always writes a new row. A
 *          missing or non-boolean answer keeps the patient's existing decision
 *          for the session (no new row); with none yet it is a no.
 */
exports.joinConsultation = asyncHandler(async (req, res) => {
  const session = await ConsultationSession.findById(req.params.id);
  if (!session) throw ApiError.notFound('Consultation not found');
  if (!session.patientId.equals(req.user._id)) {
    throw ApiError.forbidden('You are not part of this consultation');
  }
  if (!(await dieticianIsAssigned(session.dieticianId, req.user._id))) {
    throw ApiError.forbidden('You are not part of this consultation');
  }

  const refusal = joinRefusalReason(session);
  if (refusal) {
    throw ApiError.conflict(JOIN_REFUSAL_MESSAGES[refusal], `CONSULTATION_${refusal.toUpperCase()}`);
  }

  let aiConsent = false;
  if (config.consult.aiEnabled) {
    const answer = req.body?.ai_consent;
    const existing =
      typeof answer === 'boolean'
        ? null
        : await ConsultationConsent.findOne({ sessionId: session._id, patientId: req.user._id })
            .sort({ at: -1, _id: -1 })
            .select('aiConsent withdrawnAt')
            .lean();
    if (existing) {
      // A rejoin with no answer keeps the earlier decision and writes no row.
      aiConsent = existing.aiConsent === true && !existing.withdrawnAt;
    } else {
      aiConsent = answer === true;
      await ConsultationConsent.create({
        sessionId: session._id,
        patientId: req.user._id,
        aiConsent,
        textVersion: CONSENT_TEXT_VERSION,
      });
    }
  }

  let connection;
  try {
    connection = await requestRoomToken({
      room: String(session._id),
      identity: `user-${req.user._id}`,
      name: req.user.profile?.fullName || 'Patient',
      role: 'user',
      aiConsent,
    });
  } catch (err) {
    if (err instanceof ConsultServiceError) {
      throw new ApiError(502, 'Video service is unavailable, try again', 'VIDEO_SERVICE_UNAVAILABLE');
    }
    throw err;
  }

  res.status(200).json({ success: true, data: connection });
});

/**
 * @desc    Record that the patient withdrew AI note-taking consent during the
 *          call and purge AI content already stored for the session.
 *          Idempotent: a repeat leaves the first withdrawal time. Not blocked
 *          by assignment: a patient can always withdraw.
 * @route   POST /api/patient/consultations/:id/consent/withdraw
 * @access  Private (Patient)
 */
exports.withdrawAiConsent = asyncHandler(async (req, res) => {
  const session = await ConsultationSession.findById(req.params.id).select('patientId').lean();
  if (!session) throw ApiError.notFound('Consultation not found');
  if (!session.patientId.equals(req.user._id)) {
    throw ApiError.forbidden('You are not part of this consultation');
  }

  const latest = await ConsultationConsent.findOne({ sessionId: session._id }).sort({ at: -1, _id: -1 });
  if (!latest) {
    return res.status(200).json({ success: true, data: { withdrawnAt: null } });
  }

  if (!latest.withdrawnAt) {
    await ConsultationConsent.updateOne(
      { _id: latest._id, withdrawnAt: null },
      { $set: { withdrawnAt: new Date() } }
    );
  }
  await purgeAiContent(session._id);
  const updated = await ConsultationConsent.findById(latest._id).select('withdrawnAt').lean();
  res.status(200).json({ success: true, data: { withdrawnAt: updated.withdrawnAt } });
});
