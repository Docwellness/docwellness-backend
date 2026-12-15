/**
 * Shared rules for video consultation sessions: when a session counts as
 * expired, and when it may be joined. All time maths is at read time - there
 * is no cron that ends sessions.
 */

const { DietPlanRequest } = require('../models');

const MINUTE_MS = 60 * 1000;
const JOIN_EARLY_MS = 10 * MINUTE_MS;
const JOIN_LATE_MS = 120 * MINUTE_MS;

/** Whether `dieticianId` is assigned to `patientId` (same check as the patient controllers). */
const dieticianIsAssigned = (dieticianId, patientId) =>
  DietPlanRequest.exists({ patient: patientId, dieticianId });

/** The stored status, except an open session past its window reads as ended. */
function effectiveStatus(session, now = new Date()) {
  if (session.status === 'open' && now.getTime() > session.scheduledAt.getTime() + JOIN_LATE_MS) {
    return 'ended';
  }
  return session.status;
}

/** Earliest scheduledAt for which an open session is still unexpired at `now`. */
const unexpiredCutoff = (now = new Date()) => new Date(now.getTime() - JOIN_LATE_MS);

/**
 * Why `session` cannot be joined at `now`, or null when it can: one of
 * `ended`, `cancelled`, `too_early`, `too_late`.
 */
function joinRefusalReason(session, now = new Date()) {
  if (session.status === 'cancelled') return 'cancelled';
  if (session.status === 'ended') return 'ended';
  const t = now.getTime();
  const scheduled = session.scheduledAt.getTime();
  if (t < scheduled - JOIN_EARLY_MS) return 'too_early';
  if (t > scheduled + JOIN_LATE_MS) return 'too_late';
  return null;
}

const JOIN_REFUSAL_MESSAGES = {
  ended: 'This consultation has ended.',
  cancelled: 'This consultation was cancelled.',
  too_early: 'This consultation has not opened yet. You can join 10 minutes before it starts.',
  too_late: 'This consultation has ended.',
};

module.exports = {
  JOIN_EARLY_MS,
  JOIN_LATE_MS,
  JOIN_REFUSAL_MESSAGES,
  dieticianIsAssigned,
  effectiveStatus,
  unexpiredCutoff,
  joinRefusalReason,
};
