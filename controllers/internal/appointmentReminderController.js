const { Appointment, DietPlanRequest } = require('../../models');
const rules = require('../../utils/appointmentRules');
const { notifyAppointment } = require('../../utils/appointmentNotify');

const SWEEP_LIMIT = 1000;

/**
 * Morning reminder: every confirmed appointment whose clinic-zone day is
 * today, once. Each appointment is claimed with a conditional update on
 * reminderSentAt before anyone is notified, so a second run (or two runs at
 * once) sends nothing more. Requested, cancelled and other-day appointments
 * are never picked up, nor are those whose dietician is no longer the
 * patient's assigned one. `now` is injectable for tests.
 */
async function runAppointmentReminderSweep({ now = new Date() } = {}) {
  // Today on the clinic's calendar (23 or 25 hours long when the clocks change).
  const { start: dayStart, end: dayEnd } = rules.clinicDayBounds(now);
  const candidates = await Appointment.find({
    status: 'confirmed',
    reminderSentAt: null,
    startsAt: { $gte: dayStart, $lt: dayEnd },
  })
    .select('_id patientId dieticianId')
    .limit(SWEEP_LIMIT)
    .lean();

  let reminded = 0;
  for (const appointment of candidates) {
    // After a reassignment the old dietician is not told, and nobody is reminded of that visit.
    const assigned = await DietPlanRequest.findOne({ patient: appointment.patientId })
      .sort({ createdAt: -1 })
      .select('dieticianId')
      .lean();
    if (String(assigned?.dieticianId) !== String(appointment.dieticianId)) continue;

    const claim = await Appointment.updateOne(
      { _id: appointment._id, status: 'confirmed', reminderSentAt: null },
      { $set: { reminderSentAt: now } }
    );
    if (claim.modifiedCount !== 1) continue;

    await notifyAppointment(appointment.patientId, 'reminderToPatient', appointment._id);
    await notifyAppointment(appointment.dieticianId, 'reminderToDietician', appointment._id);
    reminded += 1;
  }

  return { checked: candidates.length, reminded };
}

module.exports = { runAppointmentReminderSweep };
