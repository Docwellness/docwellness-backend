const mongoose = require('mongoose');

// A patient's appointment with their assigned dietician. Three stored states
// only: "done" and "expired" are derived at read time (utils/appointmentRules.js
// effectiveStatus). `slotKey` ("<dieticianId>|<startsAt ISO>") is set while the
// appointment is requested or confirmed and unset on cancel; its unique sparse
// index is the double-booking guard (no transactions on the standalone prod
// Mongo), and a duplicate-key error (11000) means "slot already taken".
const appointmentSchema = new mongoose.Schema(
  {
    patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    dieticianId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    startsAt: { type: Date, required: true },
    durationMin: { type: Number, default: 30 },
    status: { type: String, enum: ['requested', 'confirmed', 'cancelled'], default: 'requested' },
    cancelledBy: { type: String, enum: ['patient', 'dietician', null], default: null },
    cancelledAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    reminderSentAt: { type: Date, default: null },
    slotKey: { type: String },
  },
  { timestamps: true }
);

appointmentSchema.index({ patientId: 1, startsAt: -1 });
appointmentSchema.index({ dieticianId: 1, startsAt: 1, status: 1 });
appointmentSchema.index({ slotKey: 1 }, { unique: true, sparse: true });

appointmentSchema.statics.slotKeyFor = (dieticianId, startsAt) =>
  `${dieticianId}|${new Date(startsAt).toISOString()}`;

module.exports = mongoose.model('Appointment', appointmentSchema);
