const mongoose = require('mongoose');

// A stretch of time a dietician marks as unavailable. Slots that overlap it are
// not offered to patients and cannot be requested. Existing appointments are
// left alone: blocking never cancels one (the dietician cancels it on purpose).
const appointmentBlockSchema = new mongoose.Schema(
  {
    dieticianId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    note: { type: String, default: '', maxlength: 200 },
  },
  { timestamps: true }
);

appointmentBlockSchema.index({ dieticianId: 1, startsAt: 1 });
appointmentBlockSchema.index({ dieticianId: 1, endsAt: 1 });

module.exports = mongoose.model('AppointmentBlock', appointmentBlockSchema);
