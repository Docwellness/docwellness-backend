/**
 * Dietician side of video consultations: start and end a session for an
 * assigned patient, and join it. Nothing here reads or writes
 * User.status.patientConsented or any FirstConsultation document.
 */

const { ConsultationSession, Notification, User } = require('../../models');
const ApiError = require('../../utils/api-error');
const asyncHandler = require('../../utils/async-handler');
const { requestRoomToken, ConsultServiceError } = require('../../utils/consultClient');
const { sendPushToTokens } = require('../../utils/push');
const {
  JOIN_REFUSAL_MESSAGES,
  dieticianIsAssigned,
  joinRefusalReason,
  unexpiredCutoff,
} = require('../../utils/consultationSession');

// Generic on purpose: no names, no health data in a notification or push.
const READY_TITLE = 'Video consultation';
const READY_MESSAGE = 'Your dietician is ready for a video consultation';

/**
 * Loads a session and refuses unless `req.user` is its dietician and is still
 * assigned to the patient (a reassigned dietician loses access).
 */
async function loadOwnSession(req) {
  const session = await ConsultationSession.findById(req.params.id);
  if (!session) throw ApiError.notFound('Consultation not found');
  if (
    !session.dieticianId.equals(req.user._id) ||
    !(await dieticianIsAssigned(req.user._id, session.patientId))
  ) {
    throw ApiError.forbidden('You are not part of this consultation');
  }
  return session;
}

/** In-app notification plus a best-effort push; never fails the request. */
async function notifyPatientSessionReady(session) {
  await Notification.create({
    userId: session.patientId,
    title: READY_TITLE,
    message: READY_MESSAGE,
    type: 'consultation',
    data: { sessionId: String(session._id) },
  });

  const patient = await User.findById(session.patientId).select('deviceTokens').lean();
  const tokens = (patient?.deviceTokens || []).map((t) => t.token);
  sendPushToTokens(
    tokens,
    {
      title: READY_TITLE,
      body: READY_MESSAGE,
      data: { deepLink: 'docwellness://consultation', sessionId: String(session._id) },
    },
    (deadToken) => {
      User.updateOne({ _id: session.patientId }, { $pull: { deviceTokens: { token: deadToken } } }).catch(
        () => {}
      );
    }
  );
}

/**
 * @desc    Start a consultation session for an assigned patient. Returns the
 *          existing unexpired open session for the pair instead of a second one.
 * @route   POST /api/dietician/patients/:patientId/consultations
 * @access  Private (Dietician)
 * @body    { scheduledAt?: ISO date } - API only, defaults to now
 */
exports.startConsultation = asyncHandler(async (req, res) => {
  const { patientId } = req.params;
  if (!(await dieticianIsAssigned(req.user._id, patientId))) {
    throw ApiError.forbidden('This patient is not assigned to you');
  }

  const existing = await ConsultationSession.findOne({
    patientId,
    dieticianId: req.user._id,
    status: 'open',
    scheduledAt: { $gt: unexpiredCutoff() },
  }).sort({ scheduledAt: -1 });
  if (existing) {
    return res.status(200).json({ success: true, data: existing });
  }

  let scheduledAt;
  if (req.body?.scheduledAt !== undefined) {
    scheduledAt = new Date(req.body.scheduledAt);
    if (Number.isNaN(scheduledAt.getTime())) {
      throw ApiError.badRequest('scheduledAt must be a valid date');
    }
  }

  const session = await ConsultationSession.create({
    patientId,
    dieticianId: req.user._id,
    ...(scheduledAt ? { scheduledAt } : {}),
  });
  await notifyPatientSessionReady(session);

  res.status(201).json({ success: true, data: session });
});

/**
 * @desc    End the dietician's own session. Idempotent.
 * @route   POST /api/dietician/consultations/:id/end
 * @access  Private (Dietician)
 */
exports.endConsultation = asyncHandler(async (req, res) => {
  const session = await loadOwnSession(req);
  if (session.status === 'open') {
    session.status = 'ended';
    await session.save();
  }
  res.status(200).json({ success: true, data: session });
});

/**
 * @desc    Issue connection details for the dietician's own session. Any
 *          `ai_consent` in the body is ignored: only the patient can give it.
 * @route   POST /api/dietician/consultations/:id/join
 * @access  Private (Dietician)
 */
exports.joinConsultation = asyncHandler(async (req, res) => {
  const session = await loadOwnSession(req);

  const refusal = joinRefusalReason(session);
  if (refusal) {
    throw ApiError.conflict(JOIN_REFUSAL_MESSAGES[refusal], `CONSULTATION_${refusal.toUpperCase()}`);
  }

  let connection;
  try {
    connection = await requestRoomToken({
      room: String(session._id),
      identity: `dietician-${req.user._id}`,
      name: req.user.profile?.fullName || 'Dietician',
      role: 'dietician',
      aiConsent: false,
    });
  } catch (err) {
    if (err instanceof ConsultServiceError) {
      throw new ApiError(502, 'Video service is unavailable, try again', 'VIDEO_SERVICE_UNAVAILABLE');
    }
    throw err;
  }

  res.status(200).json({ success: true, data: connection });
});
