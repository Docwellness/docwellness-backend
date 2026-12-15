const mongoose = require('mongoose');

// One video consultation between a patient and their dietician. The room id
// sent to the consult service is this document's _id (hex string). "Open"
// sessions are treated as ended 2 hours after scheduledAt at read time (see
// utils/consultationSession.js) - there is no cron that flips the status.
const consultationSessionSchema = new mongoose.Schema(
  {
    patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    dieticianId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    scheduledAt: { type: Date, default: Date.now },
    status: { type: String, enum: ['open', 'ended', 'cancelled'], default: 'open' },
  },
  { timestamps: true }
);

// "Is there an unexpired open session for this pair" and the patient's
// "current session" lookup.
consultationSessionSchema.index({ patientId: 1, dieticianId: 1, status: 1, scheduledAt: -1 });
consultationSessionSchema.index({ patientId: 1, status: 1, scheduledAt: -1 });

module.exports = mongoose.model('ConsultationSession', consultationSessionSchema);
