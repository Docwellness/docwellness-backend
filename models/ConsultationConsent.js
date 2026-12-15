const mongoose = require('mongoose');

// Append-only audit of the patient's AI note-taking answer per session. The
// latest row per session wins. Separate from User.status.patientConsented
// (first-consultation consent) and from the health-data consent.
const consultationConsentSchema = new mongoose.Schema({
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ConsultationSession', required: true },
  patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  aiConsent: { type: Boolean, required: true },
  // Version of the consent text the patient saw (utils/consultationConsentText.js).
  textVersion: { type: String, required: true },
  at: { type: Date, default: Date.now },
  withdrawnAt: { type: Date, default: null },
});

consultationConsentSchema.index({ sessionId: 1, at: -1 });
consultationConsentSchema.index({ patientId: 1 });

module.exports = mongoose.model('ConsultationConsent', consultationConsentSchema);
