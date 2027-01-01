/**
 * Dietician side of appointments: the upcoming list, confirm and cancel. A
 * dietician only reaches an appointment that names them AND for a patient they
 * are still assigned to (a DietPlanRequest naming them), the same rule as
 * consultationSession's dieticianIsAssigned. Responses carry the patient's
 * name and nothing health-related.
 */

const { Appointment, DietPlanRequest, User } = require('../../models');
const ApiError = require('../../utils/api-error');
const asyncHandler = require('../../utils/async-handler');
const rules = require('../../utils/appointmentRules');
const { notifyAppointment } = require('../../utils/appointmentNotify');

const ACTIVE = ['requested', 'confirmed'];
const LIST_LIMIT = 50;

async function loadPatientNames(patientIds) {
  const users = patientIds.length ? await User.find({ _id: { $in: patientIds } }).select('profile.fullName').lean() : [];
  return new Map(users.map((u) => [String(u._id), u.profile?.fullName || null]));
}

function toView(appointment, namesById, now) {
  return {
    id: appointment._id,
    startsAt: appointment.startsAt,
    durationMin: appointment.durationMin,
    status: rules.effectiveStatus(appointment, now),
    cancelledBy: appointment.cancelledBy || null,
    patient: { id: appointment.patientId, fullName: namesById.get(String(appointment.patientId)) || null },
  };
}

/**
 * The dietician's own appointment, still assigned. Someone else's appointment
 * answers 404 so its existence is not revealed.
 */
async function loadOwnAppointment(req) {
  const appointment = await Appointment.findOne({ _id: req.params.id, dieticianId: req.user._id }).lean();
  if (!appointment) throw ApiError.notFound('Appointment not found');
  const assigned = await DietPlanRequest.exists({ patient: appointment.patientId, dieticianId: req.user._id });
  if (!assigned) throw ApiError.forbidden('This patient is not assigned to you');
  return appointment;
}

async function respondWith(res, id, now) {
  const fresh = await Appointment.findById(id).lean();
  res.status(200).json({ success: true, data: toView(fresh, await loadPatientNames([fresh.patientId]), now) });
}

/**
 * @desc    Upcoming requested and confirmed appointments of assigned patients,
 *          soonest first, plus today's confirmed appointments that have already
 *          started (the dietician app enables "Start First Consultation" only
 *          on the appointment day, so today's row must stay until the day ends).
 * @route   GET /api/dietician/appointments
 * @access  Private (Dietician)
 */
exports.listAppointments = asyncHandler(async (req, res) => {
  const now = rules.now();
  const todayStart = rules.istMidnight(rules.istDayKey(now));
  const assignedPatientIds = await DietPlanRequest.distinct('patient', { dieticianId: req.user._id });
  const appointments = await Appointment.find({
    dieticianId: req.user._id,
    patientId: { $in: assignedPatientIds },
    $or: [
      { status: { $in: ACTIVE }, startsAt: { $gt: now } },
      { status: 'confirmed', startsAt: { $gte: todayStart, $lte: now } },
    ],
  })
    .sort({ startsAt: 1 })
    .limit(LIST_LIMIT)
    .lean();

  const names = await loadPatientNames([...new Set(appointments.map((a) => String(a.patientId)))]);
  res.status(200).json({ success: true, data: appointments.map((a) => toView(a, names, now)) });
});

/**
 * @desc    Confirm a requested appointment. Idempotent: a repeat succeeds
 *          without a second notification.
 * @route   POST /api/dietician/appointments/:id/confirm
 * @access  Private (Dietician)
 */
exports.confirmAppointment = asyncHandler(async (req, res) => {
  const appointment = await loadOwnAppointment(req);
  const now = rules.now();

  if (appointment.status === 'cancelled') {
    throw ApiError.conflict('This appointment was cancelled', 'APPOINTMENT_CANCELLED');
  }
  if (appointment.status === 'requested') {
    if (appointment.startsAt.getTime() <= now.getTime()) {
      throw ApiError.conflict('This appointment has already started', 'APPOINTMENT_STARTED');
    }
    const result = await Appointment.updateOne(
      { _id: appointment._id, status: 'requested' },
      { $set: { status: 'confirmed', confirmedAt: now } }
    );
    if (result.modifiedCount === 1) {
      await notifyAppointment(appointment.patientId, 'confirmedToPatient', appointment._id);
    }
  }

  await respondWith(res, appointment._id, now);
});

/**
 * @desc    Cancel (or decline) a requested or confirmed appointment that has not
 *          started. Idempotent: a repeat succeeds without a second notification.
 * @route   POST /api/dietician/appointments/:id/cancel
 * @access  Private (Dietician)
 */
exports.cancelAppointment = asyncHandler(async (req, res) => {
  const appointment = await loadOwnAppointment(req);
  const now = rules.now();

  if (appointment.status !== 'cancelled') {
    if (appointment.startsAt.getTime() <= now.getTime()) {
      throw ApiError.conflict('This appointment has already started', 'APPOINTMENT_STARTED');
    }
    const result = await Appointment.updateOne(
      { _id: appointment._id, status: { $in: ACTIVE } },
      {
        $set: { status: 'cancelled', cancelledBy: 'dietician', cancelledAt: now },
        $unset: { slotKey: 1 },
      }
    );
    if (result.modifiedCount === 1) {
      await notifyAppointment(appointment.patientId, 'cancelledByDietician', appointment._id);
    }
  }

  await respondWith(res, appointment._id, now);
});
