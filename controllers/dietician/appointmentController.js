/**
 * Dietician side of appointments: the upcoming list, confirm and cancel. A
 * dietician only reaches an appointment that names them AND for a patient they
 * are still assigned to (a DietPlanRequest naming them), the same rule as
 * consultationSession's dieticianIsAssigned. Responses carry the patient's
 * name and nothing health-related.
 */

const { Appointment, AppointmentBlock, DietPlanRequest, User } = require('../../models');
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
  const todayStart = rules.clinicDayBounds(now).start;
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

// ---------------------------------------------------------------------------
// Unavailability blocks: time the dietician marks as not bookable.
// ---------------------------------------------------------------------------

const HAS_TIMEZONE = /(Z|[+-]\d{2}:?\d{2})$/i;
const MAX_BLOCKS = 200;
const MAX_BLOCK_DAYS = 31;
const MAX_AHEAD_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

function toBlockView(block, affectedAppointments) {
  return {
    id: block._id,
    startsAt: block.startsAt,
    endsAt: block.endsAt,
    note: block.note || '',
    ...(affectedAppointments === undefined ? {} : { affectedAppointments }),
  };
}

const parseInstant = (raw) => {
  if (typeof raw !== 'string' || !HAS_TIMEZONE.test(raw)) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * @desc    The dietician's blocks that have not ended yet, soonest first.
 * @route   GET /api/dietician/appointments/blocks
 * @access  Private (Dietician)
 */
exports.listBlocks = asyncHandler(async (req, res) => {
  const now = rules.now();
  const blocks = await AppointmentBlock.find({ dieticianId: req.user._id, endsAt: { $gt: now } })
    .sort({ startsAt: 1 })
    .limit(MAX_BLOCKS)
    .lean();
  res.status(200).json({ success: true, data: blocks.map((b) => toBlockView(b)) });
});

/**
 * @desc    The clinic's zone and hours, so the app can lay out the Block time grid
 * @route   GET /api/dietician/appointments/clinic
 * @access  Private (Dietician)
 */
exports.getClinic = asyncHandler(async (req, res) => {
  const { timezone, openMin, closeMin, slotMin, days } = rules.getRules();
  res.status(200).json({ success: true, data: { timezone, openMin, closeMin, slotMin, days } });
});

/** The validated `{ startsAt, endsAt, note, now }` of a block request body. */
function readBlockBody(req) {
  const startsAt = parseInstant(req.body?.startsAt);
  const endsAt = parseInstant(req.body?.endsAt);
  if (!startsAt || !endsAt) {
    throw ApiError.badRequest('startsAt and endsAt must be ISO date-times with a timezone');
  }
  if (endsAt.getTime() <= startsAt.getTime()) {
    throw ApiError.badRequest('The end must be after the start');
  }
  const now = rules.now();
  if (endsAt.getTime() <= now.getTime()) {
    throw ApiError.badRequest('That time has already passed');
  }
  if (endsAt.getTime() - startsAt.getTime() > MAX_BLOCK_DAYS * DAY_MS || startsAt.getTime() > now.getTime() + MAX_AHEAD_DAYS * DAY_MS) {
    throw ApiError.badRequest(`A block can be at most ${MAX_BLOCK_DAYS} days long and start within ${MAX_AHEAD_DAYS} days`);
  }
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (note.length > 200) throw ApiError.badRequest('The note can be at most 200 characters');
  return { startsAt, endsAt, note, now };
}

/** Each distinct non-empty note once, joined, within the 200-character limit. */
const joinNotes = (notes) =>
  [...new Set(notes.map((n) => String(n || '').trim()).filter(Boolean))]
    .join(' · ')
    .slice(0, 200);

/**
 * The block that results from putting `{ startsAt, endsAt, note }` among the
 * dietician's blocks: every other block that overlaps it or touches it (ends
 * exactly where it starts, or starts exactly where it ends) is folded in, so
 * 10:00-11:00 plus 11:00-11:30 is one 10:00-11:30 block. `neighbourIds` are the
 * folded-in blocks, for the caller to delete once the merged one is saved.
 */
async function mergeWithNeighbours(dieticianId, { startsAt, endsAt, note }, exceptId) {
  const neighbours = await AppointmentBlock.find({
    dieticianId,
    startsAt: { $lte: endsAt },
    endsAt: { $gte: startsAt },
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  })
    .sort({ startsAt: 1 })
    .lean();
  const times = [startsAt.getTime(), ...neighbours.map((b) => b.startsAt.getTime())];
  const ends = [endsAt.getTime(), ...neighbours.map((b) => b.endsAt.getTime())];
  return {
    merged: {
      startsAt: new Date(Math.min(...times)),
      endsAt: new Date(Math.max(...ends)),
      note: joinNotes([...neighbours.map((b) => b.note), note]),
    },
    neighbourIds: neighbours.map((b) => b._id),
  };
}

/** Requested or confirmed appointments whose slot overlaps the span; they are never cancelled by a block. */
async function countAffected(dieticianId, startsAt, endsAt) {
  const { slotMin } = rules.getRules();
  return Appointment.countDocuments({
    dieticianId,
    status: { $in: ACTIVE },
    startsAt: { $gt: new Date(startsAt.getTime() - slotMin * 60 * 1000), $lt: endsAt },
  });
}

/**
 * @desc    Mark a stretch of time unavailable. Slots that overlap it stop being
 *          offered and cannot be requested. A block that overlaps or touches an
 *          existing one is joined with it into one. Appointments already inside
 *          it are NOT cancelled; the reply says how many there are.
 * @route   POST /api/dietician/appointments/blocks
 * @access  Private (Dietician)
 * @body    { startsAt, endsAt: ISO strings with a timezone, note?: string }
 */
exports.createBlock = asyncHandler(async (req, res) => {
  const { startsAt, endsAt, note, now } = readBlockBody(req);

  const active = await AppointmentBlock.countDocuments({ dieticianId: req.user._id, endsAt: { $gt: now } });
  if (active >= MAX_BLOCKS) {
    throw ApiError.conflict('Too many blocks. Remove some first.', 'TOO_MANY_BLOCKS');
  }

  const { merged, neighbourIds } = await mergeWithNeighbours(req.user._id, { startsAt, endsAt, note });
  const block = await AppointmentBlock.create({ dieticianId: req.user._id, ...merged });
  if (neighbourIds.length) await AppointmentBlock.deleteMany({ _id: { $in: neighbourIds }, dieticianId: req.user._id });

  const affected = await countAffected(req.user._id, startsAt, endsAt);
  res.status(201).json({ success: true, data: toBlockView(block.toObject(), affected) });
});

/**
 * @desc    Change one of the dietician's own blocks: its times and note. The
 *          result is joined with any block it now overlaps or touches.
 * @route   PATCH /api/dietician/appointments/blocks/:id
 * @access  Private (Dietician)
 * @body    { startsAt, endsAt: ISO strings with a timezone, note?: string }
 */
exports.updateBlock = asyncHandler(async (req, res) => {
  // Someone else's id answers 404 so existence is not revealed.
  const own = await AppointmentBlock.findOne({ _id: req.params.id, dieticianId: req.user._id }).select('_id').lean();
  if (!own) throw ApiError.notFound('Block not found');

  const { startsAt, endsAt, note } = readBlockBody(req);
  const { merged, neighbourIds } = await mergeWithNeighbours(req.user._id, { startsAt, endsAt, note }, own._id);
  // The note the dietician typed replaces the old one; only the notes of blocks
  // folded in are added to it.
  const updated = await AppointmentBlock.findOneAndUpdate(
    { _id: own._id, dieticianId: req.user._id },
    { $set: merged },
    { new: true }
  ).lean();
  if (!updated) throw ApiError.notFound('Block not found');
  if (neighbourIds.length) await AppointmentBlock.deleteMany({ _id: { $in: neighbourIds }, dieticianId: req.user._id });

  const affected = await countAffected(req.user._id, startsAt, endsAt);
  res.status(200).json({ success: true, data: toBlockView(updated, affected) });
});

/**
 * @desc    Remove one of the dietician's own blocks. Idempotent: removing one
 *          that is already gone succeeds.
 * @route   DELETE /api/dietician/appointments/blocks/:id
 * @access  Private (Dietician)
 */
exports.deleteBlock = asyncHandler(async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(String(req.params.id))) throw ApiError.notFound('Block not found');
  await AppointmentBlock.deleteOne({ _id: req.params.id, dieticianId: req.user._id });
  res.status(200).json({ success: true, data: { id: req.params.id } });
});
