/**
 * Patient side of appointments: see the assigned dietician's free slots, request
 * a slot, list own appointments and cancel. The server decides when the
 * WhatsApp connect link exists (confirmed, and only on the Asia/Kolkata day of
 * the appointment). Nothing here reads or writes User.status.patientConsented
 * or any FirstConsultation / DietPlanRequest document.
 */

const { Appointment, AppointmentBlock, DietPlanRequest, User } = require('../../models');
const ApiError = require('../../utils/api-error');
const asyncHandler = require('../../utils/async-handler');
const rules = require('../../utils/appointmentRules');
const { notifyAppointment } = require('../../utils/appointmentNotify');

const ACTIVE = ['requested', 'confirmed'];
const RECENT_PAST_LIMIT = 5;
const UPCOMING_LIMIT = 10;
const HAS_TIMEZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/** The dietician on the patient's newest diet plan request, or null. */
async function loadAssignedDietician(patientId) {
  const request = await DietPlanRequest.findOne({ patient: patientId })
    .sort({ createdAt: -1 })
    .select('dieticianId')
    .lean();
  if (!request?.dieticianId) return null;
  return User.findById(request.dieticianId).select('profile.fullName profile.whatsappNumber').lean();
}

function requireAssignedDietician(dietician) {
  if (!dietician) {
    throw ApiError.forbidden('Booking is not available until a dietician is assigned', 'NO_ASSIGNED_DIETICIAN');
  }
}

/**
 * The WhatsApp link for a confirmed appointment on its own Kolkata day, else null.
 * Only while the appointment's dietician is still the patient's assigned one:
 * after a reassignment the old dietician's number is never handed out.
 */
function connectFor(appointment, dietician, now, assignedDieticianId) {
  if (String(appointment.dieticianId) !== String(assignedDieticianId)) return null;
  if (rules.effectiveStatus(appointment, now) !== 'confirmed') return null;
  if (rules.clinicDayKey(now) !== rules.clinicDayKey(appointment.startsAt)) return null;

  const number = rules.resolveWhatsappNumber(dietician?.profile?.whatsappNumber);
  const url = rules.buildWhatsappUrl(
    number,
    `Hello, this is about my appointment at ${rules.clinicTimeLabel(appointment.startsAt)} ${rules.clinicZoneLabel(appointment.startsAt)}`
  );
  if (!url) {
    // Never log the number itself.
    console.warn(`[appointment] no usable WhatsApp number for appointment ${appointment._id}`);
    return null;
  }
  return { whatsappUrl: url };
}

function toView(appointment, dieticianById, now, assignedDieticianId) {
  const dietician = dieticianById.get(String(appointment.dieticianId));
  return {
    id: appointment._id,
    startsAt: appointment.startsAt,
    durationMin: appointment.durationMin,
    status: rules.effectiveStatus(appointment, now),
    cancelledBy: appointment.cancelledBy || null,
    dietician: { id: appointment.dieticianId, name: dietician?.profile?.fullName || null },
    connect: connectFor(appointment, dietician, now, assignedDieticianId),
  };
}

async function loadDieticiansById(appointments) {
  const ids = [...new Set(appointments.map((a) => String(a.dieticianId)))];
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select('profile.fullName profile.whatsappNumber').lean() : [];
  return new Map(users.map((u) => [String(u._id), u]));
}

/** The dietician's unavailability blocks that touch the span of `slots`. */
async function loadBlocks(dieticianId, slots) {
  if (!slots.length) return [];
  const { slotMin } = rules.getRules();
  const from = slots[0].startsAt;
  const to = new Date(slots[slots.length - 1].startsAt.getTime() + slotMin * 60 * 1000);
  return AppointmentBlock.find({ dieticianId, startsAt: { $lt: to }, endsAt: { $gt: from } })
    .select('startsAt endsAt')
    .lean();
}

/** An upcoming (not yet started) requested or confirmed appointment of the patient. */
const findUpcomingActive = (patientId, now) =>
  Appointment.findOne({ patientId, status: { $in: ACTIVE }, startsAt: { $gt: now } }).select('_id').lean();

/**
 * @desc    Own appointments (current and upcoming, plus the last few others),
 *          whether the patient can book, and the dietician's name.
 * @route   GET /api/patient/appointments
 * @access  Private (Patient)
 */
exports.listAppointments = asyncHandler(async (req, res) => {
  const now = rules.now();
  const patientId = req.user._id;
  // The whole Kolkata day of an appointment stays "current" (the connect link).
  const dayStart = rules.clinicDayBounds(now).start;

  const candidates = await Appointment.find({
    patientId,
    status: { $in: ACTIVE },
    startsAt: { $gte: dayStart },
  })
    .sort({ startsAt: 1 })
    .limit(UPCOMING_LIMIT)
    .lean();
  // A requested appointment that already started has expired: it is not current.
  const live = candidates.filter((a) => rules.effectiveStatus(a, now) !== 'expired');
  const recent = await Appointment.find({ patientId, _id: { $nin: live.map((a) => a._id) } })
    .sort({ startsAt: -1 })
    .limit(RECENT_PAST_LIMIT)
    .lean();

  const dietician = await loadAssignedDietician(patientId);
  const dieticianById = await loadDieticiansById([...live, ...recent]);

  const hasUpcoming = Boolean(await findUpcomingActive(patientId, now));

  let reason;
  if (!dietician) reason = 'no_assigned_dietician';
  else if (hasUpcoming) reason = 'has_active_appointment';

  res.status(200).json({
    success: true,
    data: {
      canBook: !reason,
      ...(reason ? { reason } : {}),
      dietician: dietician ? { id: dietician._id, name: dietician.profile?.fullName || null } : null,
      hours: rules.getRules(),
      appointments: [...live, ...recent].map((a) => toView(a, dieticianById, now, dietician?._id)),
    },
  });
});

/**
 * @desc    Every slot of a clinic day for the assigned dietician, free or not.
 * @route   GET /api/patient/appointments/slots?date=YYYY-MM-DD
 * @access  Private (Patient)
 */
exports.getSlots = asyncHandler(async (req, res) => {
  const { date } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !rules.clinicMidnight(date)) {
    throw ApiError.badRequest('date must be a valid YYYY-MM-DD date');
  }
  const dietician = await loadAssignedDietician(req.user._id);
  requireAssignedDietician(dietician);

  const now = rules.now();
  const slots = rules.slotsForDate(date, now);
  const held = slots.length
    ? await Appointment.find({
        dieticianId: dietician._id,
        status: { $in: ACTIVE },
        startsAt: { $gte: slots[0].startsAt, $lte: slots[slots.length - 1].startsAt },
      })
        .select('startsAt')
        .lean()
    : [];
  const heldTimes = new Set(held.map((a) => a.startsAt.getTime()));
  const blocks = await loadBlocks(dietician._id, slots);

  res.status(200).json({
    success: true,
    data: {
      date,
      dietician: { id: dietician._id, name: dietician.profile?.fullName || null },
      slots: slots.map(({ startsAt, bookable }) => {
        const taken = heldTimes.has(startsAt.getTime());
        // A time the dietician marked unavailable looks like any other closed
        // slot: greyed out, no reason given.
        const blocked = rules.overlapsBlock(startsAt, blocks);
        return { startsAt, taken, blocked, available: bookable && !taken && !blocked };
      }),
    },
  });
});

/**
 * @desc    Request an appointment with the assigned dietician.
 * @route   POST /api/patient/appointments
 * @access  Private (Patient)
 * @body    { startsAt: ISO string with a timezone designator }
 */
exports.requestAppointment = asyncHandler(async (req, res) => {
  const raw = req.body?.startsAt;
  const startsAt = typeof raw === 'string' && HAS_TIMEZONE.test(raw) ? new Date(raw) : null;
  if (!startsAt || Number.isNaN(startsAt.getTime())) {
    throw ApiError.badRequest('startsAt must be an ISO date-time with a timezone');
  }

  const patientId = req.user._id;
  const dietician = await loadAssignedDietician(patientId);
  requireAssignedDietician(dietician);

  const now = rules.now();
  if (!rules.isOfferedSlot(startsAt, now)) {
    throw ApiError.badRequest('That time is not available', 'SLOT_NOT_OFFERED');
  }
  // A time the dietician marked unavailable answers like any slot not offered.
  const blocks = await loadBlocks(dietician._id, [{ startsAt }]);
  if (rules.overlapsBlock(startsAt, blocks)) {
    throw ApiError.badRequest('That time is not available', 'SLOT_NOT_OFFERED');
  }
  if (await findUpcomingActive(patientId, now)) {
    throw ApiError.conflict('You already have an upcoming appointment', 'ALREADY_HAS_APPOINTMENT');
  }

  let appointment;
  try {
    appointment = await Appointment.create({
      patientId,
      dieticianId: dietician._id,
      startsAt,
      slotKey: Appointment.slotKeyFor(dietician._id, startsAt),
    });
  } catch (err) {
    if (err.code === 11000) throw ApiError.conflict('That time was just taken', 'SLOT_TAKEN');
    throw err;
  }

  await notifyAppointment(dietician._id, 'requestedToDietician', appointment._id);

  res.status(201).json({
    success: true,
    data: toView(appointment.toObject(), new Map([[String(dietician._id), dietician]]), now, dietician._id),
  });
});

/**
 * @desc    Cancel the patient's own requested or confirmed appointment.
 *          Idempotent: a repeat succeeds without a second notification.
 * @route   POST /api/patient/appointments/:id/cancel
 * @access  Private (Patient)
 */
exports.cancelAppointment = asyncHandler(async (req, res) => {
  // Someone else's id answers 404 so existence is not revealed.
  const appointment = await Appointment.findOne({ _id: req.params.id, patientId: req.user._id }).lean();
  if (!appointment) throw ApiError.notFound('Appointment not found');

  const now = rules.now();
  if (appointment.status !== 'cancelled') {
    if (appointment.startsAt.getTime() <= now.getTime()) {
      throw ApiError.conflict('This appointment has already started', 'APPOINTMENT_STARTED');
    }
    const result = await Appointment.updateOne(
      { _id: appointment._id, status: { $in: ACTIVE } },
      {
        $set: { status: 'cancelled', cancelledBy: 'patient', cancelledAt: now },
        $unset: { slotKey: 1 },
      }
    );
    if (result.modifiedCount === 1) {
      await notifyAppointment(appointment.dieticianId, 'cancelledByPatient', appointment._id);
    }
  }

  const fresh = await Appointment.findById(appointment._id).lean();
  const assigned = await loadAssignedDietician(req.user._id);
  res.status(200).json({ success: true, data: toView(fresh, await loadDieticiansById([fresh]), now, assigned?._id) });
});
